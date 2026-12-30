import { classic } from "./roundFixture.ts";
import { GAME_SOCKET_LEGACY_PROTOCOL } from "@mons/shared/game-socket";
import {
  compactMove,
  isSocketMoveReply,
  MOVE_SOCKET_MAX_BYTES,
  type MoveCommand,
  type SocketMoveReply,
} from "@mons/shared/game-sessions";
import { MATCH_SYNC_LEGACY_SOCKET_PROTOCOL } from "@mons/shared/match-sync";
import { env } from "cloudflare:workers";
import { Game } from "mons-rules";
import { manaTurn } from "../../../../test/fixtures/completedMatchPair.mjs";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { collectD1Telemetry } from "../src/d1Telemetry.ts";
import { commitCanonicalPlan } from "../src/profileCanonicalD1.ts";
import { materializeProfileFixture } from "../test/profileDataBoundaryFixture.ts";
import { InviteReactions } from "../src/inviteReactions.ts";
import { timerClaimFixture } from "../test/matchClaimFixture.ts";
import { unwrapMatchStateWireFixture } from "../test/matchRecordFixture.ts";
import {
  activateCanonicalApplicationFixture,
  runInAdmittedRoom,
} from "./applicationRoomFixture.ts";
import {
  evictCanonicalMatchRoom,
  matchEventEffectsFixture,
  runInCanonicalMatchRoom,
  setMoveWriteControl,
} from "./canonicalMatchTestFixture.ts";
import {
  acceptRoomSocket,
  closeGameSockets,
  enableLegacyMatchSockets,
  gameRoomRequest,
  gameSocketFixture,
} from "./gameSocketFixture.ts";

beforeAll(async () => {
  await activateCanonicalApplicationFixture();
  await setMoveWriteControl(env.PROFILE_GAMES_DB, "active");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeGameSockets();
});

async function connect(
  headers: Record<string, string | null> = {},
  initialFen = classic.initial,
) {
  const game = await gameSocketFixture({ fen: initialFen });
  const { inviteId, matchId, invite, room } = game;
  if (headers["Sec-WebSocket-Protocol"] === GAME_SOCKET_LEGACY_PROTOCOL)
    await enableLegacyMatchSockets(room);
  const playerId = invite.hostId;
  const command = await compactMove(
    {
      inviteId,
      matchId,
      playerId,
      previousFlatMovesString: "",
      flatMovesString: classic.first.input,
      fen: classic.first.fen,
    },
    initialFen,
  );
  const replies: SocketMoveReply[] = [];
  const matches: string[] = [];
  const socket = acceptRoomSocket(
    await room.fetch(gameRoomRequest(game, headers)),
    (raw) => {
      const frame = JSON.parse(raw);
      if (isSocketMoveReply(frame)) replies.push(frame);
      else if (frame.channel === "matches") matches.push(frame.message.type);
    },
  );
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener("close", ({ code }) => resolve(code), {
      once: true,
    }),
  );
  const send = (id: string, overrides: Partial<MoveCommand> = {}) =>
    JSON.stringify({ type: "move", id, command: { ...command, ...overrides } });
  const result = async (id: string) => {
    await vi.waitFor(() =>
      expect(replies.some((reply) => reply.id === id)).toBe(true),
    );
    return replies.find((reply) => reply.id === id)!.result;
  };
  const submit = async (id: string, overrides: Partial<MoveCommand> = {}) => {
    socket.send(send(id, overrides));
    return result(id);
  };
  return {
    ...game,
    playerId,
    socket,
    closed,
    send,
    submit,
    result,
    replies,
    matches,
  };
}

it("commits on the owning socket after hibernation and correlates retries and conflicts", async () => {
  const { room, playerId, submit, replies, matches } = await connect();
  await evictCanonicalMatchRoom(room);
  expect(await submit("first")).toMatchObject({
    ok: true,
    actorUid: playerId,
    outcome: "applied",
  });
  expect(await submit("retry")).toMatchObject({
    ok: true,
    outcome: "already-applied",
  });
  expect(
    await submit("conflict", { actions: [["other", "other"]] }),
  ).toMatchObject({ ok: false, message: "move-chain-conflict" });
  expect(replies.map(({ id }) => id)).toEqual(["first", "retry", "conflict"]);
  expect(matches).toHaveLength(2);
});

it("binds the target to the admitted actor, invite and match and rereads participants", async () => {
  const { invite, inviteId, submit } = await connect();
  for (const [id, change] of Object.entries({
    actor: { playerId: invite.guestId! },
    invite: { inviteId: "other", matchId: "other" },
    match: { matchId: inviteId + "1" },
  }))
    expect(await submit(id, change)).toMatchObject({
      ok: false,
      error: "permission-denied",
    });
  await env.PROFILE_GAMES_DB.prepare(
    "UPDATE invite_sources_canonical SET source_json = ?, revision = revision + 1 WHERE invite_id = ?",
  )
    .bind(JSON.stringify({ ...invite, guestId: "other" }), inviteId)
    .run();
  expect(await submit("stale")).toMatchObject({
    ok: false,
    error: "permission-denied",
  });
});

it("accepts pipelined cumulative commands once even when a short prefix arrives late", async () => {
  const { socket, send, result, submit } = await connect();
  const actions: MoveCommand["actions"] = [
    [classic.first.input, classic.first.fen],
    ["z", classic.initial],
  ];
  socket.send(send("one"));
  socket.send(send("two", { actions }));
  const [first, second] = await Promise.all([result("one"), result("two")]);
  expect(first).toMatchObject({
    ok: true,
    outcome: expect.stringMatching(/^(applied|superseded)$/),
  });
  expect(second).toMatchObject({ ok: true, outcome: "applied" });
  expect(await submit("late")).toMatchObject({
    ok: true,
    outcome: "superseded",
    flatMovesString: classic.first.input + "-z",
    fen: classic.initial,
  });
  expect(await submit("repeat", { actions })).toMatchObject({
    ok: true,
    outcome: "already-applied",
  });
});

it("serializes competing takebacks that lead to the same board and keeps the winning history after eviction", async () => {
  const { room, submit, rpc, inviteId, matchId, playerId } = await connect();
  function branch(input: string): Pick<MoveCommand, "actions"> {
    const game = new Game();
    expect(game.playFen(input).kind).toBe("complete");
    return {
      actions: [
        [input, game.toFen()],
        ["z", classic.initial],
      ],
    };
  }
  const left = branch(classic.first.input);
  const right = branch("l10,3;l9,2");
  const [a, b] = await Promise.all([
    submit("left", left),
    submit("right", right),
  ]);
  const conflict = {
    ok: false,
    error: "aborted",
    message: "move-chain-conflict",
  };
  expect(a.ok ? a : b).toMatchObject({ ok: true, outcome: "applied" });
  expect(a.ok ? b : a).toMatchObject(conflict);
  const accepted = a.ok ? left : right;
  const refused = a.ok ? right : left;
  await evictCanonicalMatchRoom(room);
  expect(await submit("late", refused)).toMatchObject(conflict);
  expect(await submit("retry", accepted)).toMatchObject({
    ok: true,
    outcome: "already-applied",
  });
  const previousFlatMovesString = accepted.actions[0]![0] + "-z";
  const key = { inviteId, matchId, playerId };
  expect(
    unwrapMatchStateWireFixture(
      await rpc.readCanonicalMatchRecord({ ...key, epoch: 2 }),
    ),
  ).toMatchObject({
    fen: classic.initial,
    flatMovesString: previousFlatMovesString,
  });
  const command = await compactMove(
    {
      ...key,
      previousFlatMovesString,
      flatMovesString: previousFlatMovesString + "-" + classic.first.input,
      fen: classic.first.fen,
    },
    classic.initial,
  );
  expect(await submit("continue", command)).toMatchObject({
    ok: true,
    outcome: "applied",
  });
});

it("a timer claim allows an exact retry but fences the next queued action", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const game = new Game();
  const initialFen = game.toFen();
  const { room, playerId, inviteId, matchId, invite, submit } = await connect(
    {},
    initialFen,
  );
  const opponentId = invite.guestId!;
  const actions: MoveCommand["actions"] = manaTurn(0)
    .guestMatch.flatMovesString.split("-")
    .map((move) => {
      expect(game.playFen(move).kind).toBe("complete");
      return [move, game.toFen()];
    });
  expect(await submit("first", { actions })).toMatchObject({
    ok: true,
    outcome: "applied",
  });
  const { timer } = unwrapMatchStateWireFixture(
    await room.startCanonicalMatchTimer({
      inviteId,
      matchId,
      playerId,
      opponentId,
      epoch: 2,
    }),
  );
  clock.mockReturnValue(timer.deadlineAtMs);
  unwrapMatchStateWireFixture(
    await room.applyCanonicalMatchEventEffects(
      matchEventEffectsFixture({
        inviteId,
        epoch: 2,
        operationId: "timer-finished",
        claims: [
          {
            matchId,
            playerId,
            opponentId,
            claim: timerClaimFixture({
              inviteId,
              playerId,
              opponentId,
              timer,
              turnNumber: timer.turnNumber,
              claimedAtMs: timer.deadlineAtMs,
            }),
          },
        ],
      }),
    ),
  );
  expect(await submit("retry", { actions })).toMatchObject({
    ok: true,
    outcome: "already-applied",
  });
  expect(
    await submit("finished", {
      actions: [...actions, ["z", initialFen]],
    }),
  ).toMatchObject({
    ok: false,
    message: "match-move-finished",
  });
});

it("rejects writes during a freeze and permits a fresh submission after reopening", async () => {
  const { submit } = await connect();
  await setMoveWriteControl(env.PROFILE_GAMES_DB, "frozen");
  try {
    expect(await submit("frozen")).toMatchObject({
      ok: false,
      message: "profile-writes-disabled",
    });
  } finally {
    await setMoveWriteControl(env.PROFILE_GAMES_DB, "active");
  }
  expect(await submit("retry")).toMatchObject({ ok: true, outcome: "applied" });
});

it("checks the linked login's live ownership on every command and rate limits the login", async () => {
  const loginUid = "linked";
  const { playerId, room, send, result, submit } = await connect({
    "X-Mons-Game-Login": loginUid,
  });
  const profileId = "profile";
  const logins = [loginUid, playerId];
  await commitCanonicalPlan(env.PROFILE_DB, {
    expectations: [
      { kind: "profile-absent", profileId },
      ...logins.map((loginUid) => ({
        kind: "login-owner-absent" as const,
        loginUid,
      })),
    ],
    mutations: [
      {
        kind: "insert-active-profile",
        value: materializeProfileFixture({
          profile: { id: profileId },
          createdAtMs: 1,
          updatedAtMs: 1,
        }),
      },
      ...logins.map((loginUid) => ({
        kind: "insert-login-owner" as const,
        value: { loginUid, profileId, createdAtMs: 1, updatedAtMs: 1 },
      })),
    ],
  });
  const limit = vi.fn(async () => ({ success: false }));
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = new InviteReactions(state, {
      ...env,
      MOVE_RATE_LIMITER: { limit },
    });
    await target.webSocketMessage(state.getWebSockets()[0]!, send("rate"));
  });
  expect(limit).toHaveBeenCalledWith({ key: "match-move:linked" });
  expect(await result("rate")).toMatchObject({
    ok: false,
    error: "resource-exhausted",
  });
  await evictCanonicalMatchRoom(room);
  expect(await submit("linked")).toMatchObject({
    ok: true,
    actorUid: playerId,
    outcome: "applied",
  });
  await commitCanonicalPlan(env.PROFILE_DB, {
    expectations: [
      { kind: "login-owner-revision", profileId, loginUid, revision: 1 },
    ],
    mutations: [{ kind: "delete-login-owner", loginUid }],
  });
  expect(await submit("unlinked")).toMatchObject({
    ok: false,
    error: "permission-denied",
  });
});

it("rejects an admission if writes freeze and reopen while reading the invite", async () => {
  const { room, send, result, submit } = await connect();
  await runInCanonicalMatchRoom(room, async (instance, state) => {
    const db = env.PROFILE_GAMES_DB;
    const withSession = db.withSession.bind(db);
    const admission = vi
      .spyOn(db, "withSession")
      .mockImplementationOnce((...args) => {
        const session = withSession(...args);
        const batch = session.batch.bind(session);
        vi.spyOn(session, "batch").mockImplementationOnce(
          async (statements) => {
            const rows = await batch(statements);
            await setMoveWriteControl(db, "frozen");
            await setMoveWriteControl(db, "active");
            return rows;
          },
        );
        return session;
      });
    try {
      await instance.webSocketMessage(state.getWebSockets()[0]!, send("stale"));
    } finally {
      admission.mockRestore();
    }
  });
  expect(await result("stale")).toMatchObject({
    ok: false,
    message: "profile-writes-disabled",
  });
  expect(await submit("fresh")).toMatchObject({ ok: true, outcome: "applied" });
});

it("closes a session expiring during rate admission without committing", async () => {
  const expiry = Date.now() + 120_000;
  const { room, send, closed, inviteId, matchId, playerId, rpc } =
    await connect({ "X-Mons-Session-Expires-At": String(expiry) });
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const now = vi.spyOn(Date, "now");
    const target = new InviteReactions(state, {
      ...env,
      MOVE_RATE_LIMITER: {
        limit: async () => {
          now.mockReturnValue(expiry);
          return { success: true };
        },
      },
    });
    try {
      await target.webSocketMessage(state.getWebSockets()[0]!, send("expired"));
    } finally {
      now.mockRestore();
    }
  });
  expect(await closed).toBe(4001);
  expect(
    unwrapMatchStateWireFixture(
      await rpc.readCanonicalMatchRecord({
        inviteId,
        matchId,
        playerId,
        epoch: 2,
      }),
    ),
  ).toMatchObject({ fen: classic.initial });
});

const legacy = {
  "Sec-WebSocket-Protocol": GAME_SOCKET_LEGACY_PROTOCOL,
  "X-Mons-Game-Login": null,
};

it("retires a connected v1 spectator when a heartbeat reaches the upgraded room", async () => {
  const { room, closed } = await connect({
    ...legacy,
    "X-Mons-Game-Actor": null,
    "X-Mons-Game-Role": "spectator",
  });
  await runInAdmittedRoom(room, async (_, state) => {
    const target = new InviteReactions(state, { ...env, MOVE_PROTOCOL: "v2" });
    await target.webSocketMessage(state.getWebSockets()[0]!, "ping");
  });
  expect(await closed).toBe(1012);
});

it("retires idle v1 game and match sockets on the first alarm after cutover", async () => {
  const { room, closed, inviteId, matchId } = await connect(legacy);
  const match = acceptRoomSocket(
    await room.fetch(
      new Request("https://room.internal/matches/socket", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": MATCH_SYNC_LEGACY_SOCKET_PROTOCOL,
          "X-Mons-Match-Invite": inviteId,
          "X-Mons-Match-Match": matchId,
          "X-Mons-Match-Authenticated": "0",
          "X-Mons-Match-Protected": "0",
          "X-Mons-Match-Revision": "1",
          "X-Mons-Match-Role": "spectator",
        },
      }),
    ),
    () => {},
  );
  const matchClosed = new Promise<number>((resolve) =>
    match.addEventListener("close", ({ code }) => resolve(code), {
      once: true,
    }),
  );
  await evictCanonicalMatchRoom(room);
  await runInAdmittedRoom(room, async (_, state) => {
    const target = new InviteReactions(state, { ...env, MOVE_PROTOCOL: "v2" });
    await target.alarm();
  });
  expect(await closed).toBe(1012);
  expect(await matchClosed).toBe(1012);
});

it("batches invite checks with admission and rechecks authority once before the local commit", async () => {
  const { room, send, result } = await connect();
  const metrics: unknown[] = [];
  await runInCanonicalMatchRoom(room, async (_, state) => {
    await collectD1Telemetry(
      env,
      async (measured) => {
        const target = new InviteReactions(state, measured);
        await target.webSocketMessage(
          state.getWebSockets()[0]!,
          send("measured"),
        );
      },
      { onComplete: (summary) => metrics.push(summary) },
    );
  });
  expect(await result("measured")).toMatchObject({
    ok: true,
    outcome: "applied",
  });
  expect(metrics).toMatchObject([
    {
      d1: { calls: 3, failedCalls: 0 },
      databases: { PROFILE_GAMES_DB: { calls: 3 } },
    },
  ]);
});

it("closes on a blank intermediate position before rate limiting or dispatch", async () => {
  const { room, send, closed, replies } = await connect();
  const limit = vi.fn(async () => ({ success: true }));
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = new InviteReactions(state, {
      ...env,
      MOVE_RATE_LIMITER: { limit },
    });
    await target.webSocketMessage(
      state.getWebSockets()[0]!,
      send("invalid", {
        actions: [
          [classic.first.input, " \t\n"],
          ["z", classic.initial],
        ],
      }),
    );
  });
  expect(await closed).toBe(1008);
  expect(limit).not.toHaveBeenCalled();
  expect(replies).toHaveLength(0);
});

it.each(["legacy", "spectator", "malformed", "binary", "oversize"])(
  "never accepts %s move frames",
  async (kind) => {
    const { socket, closed, send } = await connect(
      kind === "legacy"
        ? legacy
        : kind === "spectator"
          ? {
              "X-Mons-Game-Actor": null,
              "X-Mons-Game-Login": null,
              "X-Mons-Game-Role": "spectator",
            }
          : {},
    );
    socket.send(
      kind === "malformed"
        ? "{}"
        : kind === "binary"
          ? new ArrayBuffer(2)
          : kind === "oversize"
            ? "x".repeat(MOVE_SOCKET_MAX_BYTES + 1)
            : send("invalid"),
    );
    expect(await closed).toBe(1008);
  },
);

it("keeps v2 commands and replies working when delivery rolls back to full snapshots", async () => {
  const { room, result, send, matches } = await connect();
  await evictCanonicalMatchRoom(room);
  await runInCanonicalMatchRoom(room, async (_, state) => {
    const target = new InviteReactions(state, {
      ...env,
      MOVE_PROTOCOL: "v2-snapshots",
    });
    await target.webSocketMessage(state.getWebSockets()[0]!, send("fallback"));
  });
  expect(await result("fallback")).toMatchObject({
    ok: true,
    outcome: "applied",
  });
  await expect.poll(() => matches).toEqual(["snapshot", "snapshot"]);
});
