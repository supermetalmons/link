import { classic } from "./roundFixture.ts";
import { APPLICATION_DATA_SOCKET_PROTOCOL } from "@mons/shared/data-contract";
import {
  GAME_SOCKET_PROTOCOL,
  isGameSocketMessage,
  type GameSocketMessage,
} from "@mons/shared/game-socket";
import { INVITE_METADATA_SOCKET_PROTOCOL } from "@mons/shared/invite-metadata";
import {
  INVITE_WAGERS_REFRESH_MS,
  INVITE_WAGERS_SOCKET_PROTOCOL,
} from "@mons/shared/invite-wagers";
import {
  MATCH_SYNC_SOCKET_PROTOCOL,
  applyMatchSyncDelta,
} from "@mons/shared/match-sync";
import { MATCH_TIMER_TERMINAL } from "@mons/shared/timers";
import {
  REACTION_HEARTBEAT_REQUEST,
  REACTION_HEARTBEAT_RESPONSE,
  REACTION_SOCKET_PROTOCOL,
} from "@mons/shared/reactions";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { InviteChannelsRoom } from "../src/inviteChannelsRoom.ts";
import type { MatchStateStore } from "../src/matchStateStore.ts";
import {
  MATCH_SYNC_REPAIR_MS,
  type MatchSyncRoom,
} from "../src/matchSyncRoom.ts";
import type { ReactionChannel } from "../src/reactionChannel.ts";
import type { WagerStateSnapshot } from "../src/wagerStateD1.ts";
import { handleRequest } from "../src/router.ts";
import { issueSessionAccessToken } from "../src/sessionAuth.ts";
import { unwrapMatchStateWireFixture } from "../test/matchRecordFixture.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import {
  matchEventEffectsFixture,
  runInCanonicalMatchRoom,
} from "./canonicalMatchTestFixture.ts";
import {
  acceptGameSocket,
  acceptRoomSocket,
  closeGameSockets,
  gameRoomRequest,
  gameSocketFixture,
} from "./gameSocketFixture.ts";
import { subscriptionWagerFixture } from "./wagerSubscriptionFixture.ts";

type Game = Awaited<ReturnType<typeof gameSocketFixture>>;
type Channel = GameSocketMessage["channel"];

beforeAll(activateCanonicalApplicationFixture);
afterEach(closeGameSockets);

function upgrade(
  { inviteId, matchId }: Game,
  channel: Channel | "game",
  token?: string,
) {
  const [endpoint, protocol] = {
    game: [`matches/${matchId}/live`, GAME_SOCKET_PROTOCOL],
    matches: [`matches/${matchId}/socket`, MATCH_SYNC_SOCKET_PROTOCOL],
    metadata: ["metadata/socket", INVITE_METADATA_SOCKET_PROTOCOL],
    wagers: ["wagers/socket", INVITE_WAGERS_SOCKET_PROTOCOL],
    reaction: [`reactions/socket?matchId=${matchId}`, REACTION_SOCKET_PROTOCOL],
  }[channel];
  return new Request(`https://api.mons.link/invites/${inviteId}/${endpoint}`, {
    headers: {
      Upgrade: "websocket",
      Origin: "https://mons.link",
      "CF-Connecting-IP": "192.0.2.36",
      "Sec-WebSocket-Protocol": `${protocol}, ${APPLICATION_DATA_SOCKET_PROTOCOL}${token ? `, bearer.${token}` : ""}`,
    },
  });
}

async function openAuthenticatedGame(game: Game, uid: string) {
  const env: Env = {
    ...game.env,
    SESSION_JWT_KEYS: JSON.stringify({
      activeKid: "test",
      keys: { test: "A".repeat(43) },
    }),
  };
  const { accessToken } = await issueSessionAccessToken(
    { uid, sessionId: crypto.randomUUID() },
    env,
    Date.now(),
  );
  const context = createExecutionContext();
  const response = await handleRequest(
    upgrade(game, "game", accessToken),
    env,
    {},
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

async function openGame(game: Game, uid?: string) {
  const response = uid
    ? await openAuthenticatedGame(game, uid)
    : await exports.default.fetch(upgrade(game, "game"));
  const client = acceptGameSocket(response);
  await expect.poll(() => client.frames.length).toBe(4);
  expect(client.frames.map(({ channel }) => channel).sort()).toEqual([
    "matches",
    "metadata",
    "reaction",
    "wagers",
  ]);
  expect(
    client.frames.every(({ message }) => message.type === "snapshot"),
  ).toBe(true);
  expect(client.frames.every((frame) => isGameSocketMessage(frame))).toBe(true);
  return client;
}

function messages(frames: GameSocketMessage[], channel: Channel) {
  return frames
    .filter((frame) => frame.channel === channel)
    .map(({ message }) => message);
}

function moveRequest({ inviteId, matchId, invite }: Game) {
  return {
    inviteId,
    matchId,
    epoch: 2,
    playerId: "host-login",
    opponentId: invite.guestId,
    previousFlatMovesString: "",
    flatMovesString: classic.first.input,
    fen: classic.first.fen,
  };
}

async function submitMove(game: Game) {
  const move = await game.rpc.submitCanonicalMove(moveRequest(game));
  expect(unwrapMatchStateWireFixture(move)).toMatchObject({
    outcome: "applied",
  });
}

async function storeWager({ env, inviteId, matchId }: Game) {
  const proposal = { material: "dust", count: 2, createdAt: 1 };
  const wager = subscriptionWagerFixture({
    proposals: { "host-login": proposal },
  });
  await env.PROFILE_DB.prepare(
    "INSERT INTO invite_wager_states_canonical (invite_id, match_id, wager_json, resolution_marker, revision, updated_at_ms) VALUES (?, ?, ?, 0, 1, 1)",
  )
    .bind(inviteId, matchId, JSON.stringify(wager))
    .run();
  return proposal;
}

it("admits a participant and both kinds of spectators on one socket each, with identical baselines and live moves", async () => {
  const guestId = "g".repeat(28);
  const game = await gameSocketFixture({ guestId });
  const participant = await openGame(game, guestId);
  const watcher = await openGame(game, "w".repeat(28));
  const spectator = await openGame(game);
  const attachments = await runInCanonicalMatchRoom(
    game.room,
    (_instance, state) =>
      state.getWebSockets().map((socket) => socket.deserializeAttachment()),
  );
  expect(attachments).toHaveLength(3);
  expect(attachments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        channel: "game",
        role: "guest",
        actorUid: guestId,
        authenticated: true,
      }),
      expect.objectContaining({
        channel: "game",
        role: "spectator",
        actorUid: null,
        authenticated: true,
      }),
      expect.objectContaining({
        channel: "game",
        role: "spectator",
        actorUid: null,
        authenticated: false,
      }),
    ]),
  );
  expect(watcher.frames).toEqual(participant.frames);
  expect(spectator.frames).toEqual(participant.frames);
  expect(messages(participant.frames, "matches")[0]).toMatchObject({
    snapshot: {
      matchId: game.matchId,
      hostMatch: { fen: classic.initial },
      guestMatch: { color: "black" },
    },
  });
  await submitMove(game);
  for (const client of [participant, watcher, spectator]) {
    client.socket.send(REACTION_HEARTBEAT_REQUEST);
    await expect
      .poll(() => client.raw.includes(REACTION_HEARTBEAT_RESPONSE))
      .toBe(true);
    await expect.poll(() => client.frames.length).toBe(6);
    expect(client.frames[4]).toMatchObject({
      channel: "matches",
      message: {
        type: "delta",
        baseRevision: 1,
        revision: 2,
        host: {
          playerId: "host-login",
          from: 0,
          append: classic.first.input,
          fen: classic.first.fen,
        },
        guest: null,
      },
    });
    expect(client.frames[5]).toEqual({
      channel: "matches",
      message: {
        type: "revision",
        schemaVersion: 2,
        inviteId: game.inviteId,
        matchId: game.matchId,
        revision: 2,
      },
    });
  }
});

it("admits staggered listeners when each new wager read overlaps an earlier handshake", async () => {
  const game = await gameSocketFixture();
  await runInCanonicalMatchRoom(game.room, async (instance, state) => {
    const gates = Array.from({ length: 4 }, () => ({
      prepared: Promise.withResolvers<void>(),
      reading: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    }));
    let reads = 0;
    let preparations = 0;
    const runtime = instance as unknown as {
      wagerReader: () => Promise<[]>;
      reactions: ReactionChannel;
    };
    const prepare = runtime.reactions.prepareSnapshot.bind(runtime.reactions);
    runtime.reactions.prepareSnapshot = async (...args) => {
      const gate = gates[preparations++];
      const snapshot = await prepare(...args);
      gate?.prepared.resolve();
      return snapshot;
    };
    runtime.wagerReader = async () => {
      const gate = gates[reads++];
      gate?.reading.resolve();
      await gate?.release.promise;
      return [];
    };
    const pending: Promise<Response>[] = [];
    for (const [index, gate] of gates.entries()) {
      pending.push(instance.fetch(gameRoomRequest(game)));
      await gate.prepared.promise;
      gates[index - 1]?.release.resolve();
      await gate.reading.promise;
    }
    gates.at(-1)!.release.resolve();
    const responses = await Promise.all(pending);
    try {
      expect(responses.map((response) => response.status)).toEqual([
        101, 101, 101, 101,
      ]);
      expect(state.getWebSockets()).toHaveLength(4);
      expect(reads).toBe(4);
    } finally {
      for (const { webSocket } of responses) {
        webSocket?.accept();
        webSocket?.close(1000);
      }
    }
  });
});

it.each([INVITE_WAGERS_REFRESH_MS - 1, INVITE_WAGERS_REFRESH_MS])(
  "rechecks wagers after a missed notification only once the snapshot expires (age %i ms)",
  async (age) => {
    const game = await gameSocketFixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let wagerReads = 0;
    try {
      await runInCanonicalMatchRoom(game.room, (instance, state) => {
        const runtime = instance as unknown as {
          inviteChannels: InviteChannelsRoom;
          wagerReader: (id: string) => Promise<WagerStateSnapshot[]>;
        };
        const { inviteChannels, wagerReader } = runtime;
        vi.spyOn(runtime, "wagerReader").mockImplementation(async (id) => {
          wagerReads++;
          const rows = await wagerReader(id);
          if (wagerReads === 1) clock.mockReturnValue(now + 100);
          return rows;
        });
        const read = inviteChannels.readGameWagers.bind(inviteChannels);
        vi.spyOn(inviteChannels, "readGameWagers").mockImplementationOnce(
          async (id) => {
            const original = await read(id);
            await storeWager(game);
            clock.mockReturnValue(now + age);
            if (age >= INVITE_WAGERS_REFRESH_MS) {
              await state.storage.deleteAlarm();
              await instance.alarm();
            }
            return original;
          },
        );
      });
      const live = await openGame(game);
      const [welcome] = messages(live.frames, "wagers");
      if (age < INVITE_WAGERS_REFRESH_MS) {
        expect(wagerReads).toBe(1);
        expect(welcome).toMatchObject({ snapshot: { revision: 1 } });
      } else {
        expect(wagerReads).toBe(2);
        expect(welcome).toMatchObject({
          snapshot: {
            revision: 2,
            wagers: {
              [game.matchId]: { proposals: { "host-login": { count: 2 } } },
            },
          },
        });
      }
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it("shares a blocked match refresh across admissions while independent wagers advance", async () => {
  const game = await gameSocketFixture();
  await runInCanonicalMatchRoom(game.room, async (instance, state) => {
    const { matchSync, matchState } = instance as unknown as {
      matchSync: {
        dependencies: { scheduleAlarm(atMs: number): Promise<void> };
      };
      matchState: MatchStateStore;
    };
    const reads = vi.spyOn(matchState, "readSyncState");
    const schedule = matchSync.dependencies.scheduleAlarm;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    matchSync.dependencies.scheduleAlarm = async (atMs) => {
      started.resolve();
      await resume.promise;
      return schedule(atMs);
    };
    const pending = Promise.all(
      Array.from({ length: 4 }, async () => {
        const { status, webSocket } = await instance.fetch(
          gameRoomRequest(game),
        );
        const frames: GameSocketMessage[] = [];
        webSocket?.addEventListener("message", ({ data }) => {
          frames.push(JSON.parse(String(data)));
        });
        webSocket?.accept();
        return { status, webSocket, frames };
      }),
    );
    try {
      await started.promise;
      const proposal = await storeWager(game);
      await instance.notifyWagersChanged(game.inviteId);
      let completed = false;
      const fresh = instance.readWagers(game.inviteId).then((value) => {
        completed = true;
        return value;
      });
      await expect.poll(() => completed).toBe(true);
      const current = await fresh;
      if (current.status !== "ok") throw new Error("missing-wager");
      expect(
        current.snapshot.wagers[game.matchId]?.proposals["host-login"],
      ).toEqual(proposal);
      expect(state.getWebSockets()).toHaveLength(0);
      resume.resolve();
      const responses = await pending;
      expect(reads).toHaveBeenCalledTimes(1);
      expect(responses.map(({ status }) => status)).toEqual([
        101, 101, 101, 101,
      ]);
      await expect
        .poll(() => responses.map(({ frames }) => frames.length))
        .toEqual([4, 4, 4, 4]);
      for (const { frames } of responses)
        expect(messages(frames, "wagers")).toMatchObject([
          { snapshot: current.snapshot },
        ]);
    } finally {
      resume.resolve();
      for (const { webSocket } of await pending) webSocket?.close(1000);
      reads.mockRestore();
      matchSync.dependencies.scheduleAlarm = schedule;
    }
  });
});

it.each([
  { closeLast: true, move: "complete" },
  { closeLast: false, move: "complete" },
  { closeLast: true, move: "pending" },
  { closeLast: false, move: "pending" },
])(
  "repairs missed updates after a shared admission inherits an in-flight move (move=$move at join, last listener closed=$closeLast)",
  async ({ closeLast, move }) => {
    const game = await gameSocketFixture();
    const { room, inviteId, matchId } = game;
    await openGame(game);
    await runInCanonicalMatchRoom(room, async (instance, state) => {
      const { matchSync, inviteChannels, reactions } = instance as unknown as {
        matchSync: MatchSyncRoom;
        inviteChannels: InviteChannelsRoom;
        reactions: ReactionChannel;
      };
      const first = state.getWebSockets()[0]!;
      const earlier = matchSync.nextAlarm();
      if (earlier === null) throw new Error("missing-initial-deadline");
      const now = earlier - MATCH_SYNC_REPAIR_MS + 1_000;
      const due = closeLast ? now + MATCH_SYNC_REPAIR_MS : earlier;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const resume = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const read = inviteChannels.readMetadata.bind(inviteChannels);
      vi.spyOn(inviteChannels, "readMetadata").mockImplementationOnce(
        async (...args) => {
          started.resolve();
          await resume.promise;
          return read(...args);
        },
      );
      const push = vi.spyOn(matchSync, "publishMove");
      const submitted = instance.submitCanonicalMove(moveRequest(game));
      let socket: WebSocket | undefined;
      try {
        await started.promise;
        if (closeLast) await instance.webSocketClose(first);
        expect(matchSync.nextAlarm()).toBe(closeLast ? null : earlier);
        if (move === "pending") {
          const readMatch = matchSync.read.bind(matchSync);
          vi.spyOn(matchSync, "read").mockImplementationOnce((...args) => {
            const joined = readMatch(...args);
            resume.resolve();
            return joined;
          });
        } else {
          const prepare = reactions.prepareSnapshot.bind(reactions);
          vi.spyOn(reactions, "prepareSnapshot").mockImplementationOnce(
            async (...args) => {
              resume.resolve();
              await push.mock.results[0]!.value;
              return prepare(...args);
            },
          );
        }
        const response = await instance.fetch(gameRoomRequest(game));
        expect(response.status).toBe(101);
        socket = response.webSocket!;
        const frames: GameSocketMessage[] = [];
        socket.addEventListener("message", ({ data }) => {
          frames.push(JSON.parse(String(data)));
        });
        socket.accept();
        await expect
          .poll(() => messages(frames, "matches"))
          .toMatchObject([
            { snapshot: { hostMatch: { fen: classic.first.fen } } },
          ]);
        expect(matchSync.nextAlarm()).toBe(due);
        if (!closeLast) await instance.webSocketClose(first);
        unwrapMatchStateWireFixture(
          await instance.applyCanonicalMatchEventEffects(
            matchEventEffectsFixture({
              inviteId,
              epoch: 2,
              operationId: "lost-event-notification",
              terminalTimers: [{ matchId, playerId: "host-login" }],
            }),
            { deferNotifications: true },
          ),
        );
        clock.mockReturnValue(due);
        await instance.alarm();
        await expect
          .poll(() => messages(frames, "matches")[1])
          .toMatchObject({
            snapshot: { hostMatch: { timer: MATCH_TIMER_TERMINAL } },
          });
        const active = state
          .getWebSockets()
          .filter((s) => s.readyState === WebSocket.OPEN);
        expect(active).toHaveLength(1);
        await instance.webSocketClose(active[0]!);
        expect(matchSync.nextAlarm()).toBeNull();
      } finally {
        resume.resolve();
        socket?.close(1000);
        vi.restoreAllMocks();
        await submitted;
      }
    });
  },
);

it("delivers the same live updates as all four legacy sockets and restores current state on reconnect", async () => {
  const game = await gameSocketFixture();
  const { env, room, inviteId, matchId, invite } = game;
  const live = await openGame(game);
  const legacy = new Map<Channel, unknown[]>();
  for (const channel of [
    "metadata",
    "wagers",
    "matches",
    "reaction",
  ] as const) {
    const response = await exports.default.fetch(upgrade(game, channel));
    const received: unknown[] = [];
    acceptRoomSocket(response, (raw) => received.push(JSON.parse(raw)));
    legacy.set(channel, received);
    await expect.poll(() => received).toEqual(messages(live.frames, channel));
  }
  await submitMove(game);
  const reaction = {
    uuid: crypto.randomUUID(),
    matchId,
    kind: "yo",
    variation: 1,
  };
  expect(await room.publish("host-login", reaction)).toBe("published");
  expect(
    await room.updatePresentation("host-login", matchId, {
      operationId: crypto.randomUUID(),
      expectedRevision: 0,
      emojiId: 1001,
      aura: "rainbow",
    }),
  ).toMatchObject({ status: "updated" });

  const proposal = await storeWager(game);
  await room.notifyWagersChanged(inviteId);

  const hostRematches = { state: "open", indices: [1] };
  await env.PROFILE_GAMES_DB.prepare(
    "UPDATE invite_sources_canonical SET source_json = ?, revision = 2, updated_at_ms = 2 WHERE invite_id = ?",
  )
    .bind(JSON.stringify({ ...invite, hostRematches }), inviteId)
    .run();
  await room.notifyMetadataChanged(inviteId);

  await expect.poll(() => live.frames.length).toBe(9);
  expect(live.frames.every((frame) => isGameSocketMessage(frame))).toBe(true);
  for (const [channel, received] of legacy) {
    const delivered = messages(live.frames, channel);
    expect(delivered).toHaveLength(channel === "reaction" ? 3 : 2);
    await expect.poll(() => received).toEqual(delivered);
  }
  expect(messages(live.frames, "reaction").slice(1)).toMatchObject([
    { type: "reaction", senderUid: "host-login", reaction },
    {
      type: "presentation",
      presentation: { actorUid: "host-login", emojiId: 1001, aura: "rainbow" },
    },
  ]);
  expect(messages(live.frames, "metadata")[1]).toMatchObject({
    snapshot: { hostRematches },
  });
  expect(messages(live.frames, "wagers")[1]).toMatchObject({
    snapshot: {
      wagers: { [matchId]: { proposals: { "host-login": proposal } } },
    },
  });

  live.socket.close(1000, "Reconnect");
  const reconnected = await openGame(game);
  const [first, move] = live.frames
    .filter((frame) => frame.channel === "matches")
    .map((frame) => frame.message);
  if (first?.type !== "snapshot" || move?.type !== "delta")
    throw new Error("unexpected-match-frames");
  expect(messages(reconnected.frames, "matches")[0]).toEqual({
    schemaVersion: 1,
    type: "snapshot",
    snapshot: applyMatchSyncDelta(first.snapshot, move),
  });
  for (const channel of ["metadata", "wagers"] as const)
    expect(messages(reconnected.frames, channel)[0]).toEqual(
      messages(live.frames, channel).at(-1),
    );
  expect(messages(reconnected.frames, "reaction")[0]).toMatchObject({
    type: "snapshot",
    reactions: { "host-login": reaction },
    presentation: {
      players: { "host-login": { emojiId: 1001, aura: "rainbow" } },
    },
  });
});
