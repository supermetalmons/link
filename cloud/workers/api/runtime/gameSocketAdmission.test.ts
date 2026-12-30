import { classic } from "./roundFixture.ts";
import type { GameSocketMessage } from "@mons/shared/game-socket";
import { MATCH_SYNC_REFRESH_MS } from "@mons/shared/match-sync";
import {
  REACTION_HEARTBEAT_REQUEST,
  REACTION_HEARTBEAT_RESPONSE,
} from "@mons/shared/reactions";
import { MATCH_TIMER_TERMINAL } from "@mons/shared/timers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApplicationDataUnavailable } from "../src/applicationDataRecords.ts";
import type { InviteAlarmCoordinator } from "../src/inviteAlarmCoordinator.ts";
import type { InviteChannelsRoom } from "../src/inviteChannelsRoom.ts";
import type { InviteWagersReadResult } from "../src/inviteWagers.ts";
import {
  MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT,
  MAX_INVITE_REACTION_SPECTATORS_PER_IP,
} from "../src/inviteReactions.ts";
import {
  buildMatchPresentationRegistrationStatements,
  prepareCreatedMatchPresentations,
} from "../src/matchPresentationRegistry.ts";
import type { MatchSyncRoom } from "../src/matchSyncRoom.ts";
import type { ReactionChannel } from "../src/reactionChannel.ts";
import type { WagerStateSnapshot } from "../src/wagerStateD1.ts";
import { decodeSocketAttachment } from "../src/socketAttachmentRecords.ts";
import { admissionSocketTags } from "../src/socketTags.ts";
import {
  matchDocumentFixture,
  unwrapMatchStateWireFixture,
} from "../test/matchRecordFixture.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import {
  admittedLocalMatchRoom,
  evictCanonicalMatchRoom,
  matchEventEffectsFixture,
  runCanonicalMatchAlarm,
  runInCanonicalMatchRoom,
} from "./canonicalMatchTestFixture.ts";
import {
  gameRoomRequest,
  gameSocketFixture,
  acceptGameSocket,
  closeGameSockets,
  expectFailedHostWelcomes,
} from "./gameSocketFixture.ts";

beforeAll(activateCanonicalApplicationFixture);
afterEach(async () => {
  vi.restoreAllMocks();
  await closeGameSockets();
});

const spectator = {
  "X-Mons-Game-Actor": null,
  "X-Mons-Game-Login": null,
  "X-Mons-Game-Role": "spectator",
  "X-Mons-Game-Authenticated": "0",
  "X-Mons-Session-Id": null,
  "X-Mons-Session-Expires-At": null,
};

function closed(socket: WebSocket) {
  return new Promise<number>((resolve) =>
    socket.addEventListener("close", ({ code }) => resolve(code), {
      once: true,
    }),
  );
}

async function proposedRematch() {
  const game = await gameSocketFixture();
  const { invite, inviteId, env } = game;
  const matchId = inviteId + "1";
  const db = env.PROFILE_GAMES_DB;
  const host = invite.hostId;
  const guest = invite.guestId!;
  const seeds = await prepareCreatedMatchPresentations(
    env,
    [host, guest].map((actorUid, index) => ({
      inviteId,
      matchId,
      actorUid,
      emojiId: index + 1,
      aura: "none",
      sourceId: "rematch",
    })),
  );
  const commit = (actor: string, ...finish: D1PreparedStatement[]) =>
    db.batch([
      ...buildMatchPresentationRegistrationStatements(
        db,
        seeds.filter((row) => row.actorUid === actor),
        2,
      ),
      db
        .prepare(
          "UPDATE invite_sources_canonical SET source_json = ?, revision = revision + 1 WHERE invite_id = ?",
        )
        .bind(
          JSON.stringify({
            ...invite,
            hostRematches: { state: "open", indices: [1] },
            guestRematches: {
              state: "open",
              indices: actor === guest ? [1] : [],
            },
          }),
          inviteId,
        ),
      ...finish,
    ]);
  const creation = (playerId: string) => ({
    inviteId,
    epoch: 2,
    records: [
      {
        playerId,
        matchId,
        marker: "rematch-" + playerId,
        value: matchDocumentFixture({
          color: playerId === host ? "black" : "white",
          emojiId: playerId === host ? 1 : 2,
        }),
      },
    ],
  });
  unwrapMatchStateWireFixture(
    await game.rpc.createCanonicalMatch(creation(host)),
  );
  await commit(host);
  return { ...game, matchId, host, guest, db, creation, commit };
}

async function beginAcceptance(db: D1Database, inviteId: string) {
  await db.batch([
    db
      .prepare(
        "INSERT INTO game_session_transitions_canonical (transition_id, invite_id, payload_json, status, created_at_ms, updated_at_ms) VALUES ('transition', ?, ?, 'pending', 1, 1)",
      )
      .bind(
        inviteId,
        JSON.stringify({
          version: 3,
          inviteId,
          inviteSourceEpoch: 1,
          inviteMutations: [],
          transitionId: "transition",
          operationDigest: "a".repeat(64),
          resources: [inviteId],
          mutations: [],
          creations: [],
          createdAtMs: 1,
        }),
      ),
    db
      .prepare(
        "INSERT INTO game_session_transition_resources_canonical (resource_key, transition_id) VALUES (?, 'transition')",
      )
      .bind(inviteId),
  ]);
}

async function readInitialFrames(response: Response) {
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const frames: GameSocketMessage[] = [];
  socket.addEventListener("message", ({ data }) => {
    frames.push(JSON.parse(String(data)));
  });
  socket.accept();
  try {
    await vi.waitFor(() => expect(frames).toHaveLength(4));
    return frames;
  } finally {
    socket.close(1000);
  }
}

describe("shared game admission", () => {
  it.each([false, true])(
    "only delivers a prepared rematch appearance if committed during admission (accepted=%s)",
    async (accepted) => {
      const game = await proposedRematch();
      const { room, inviteId, host, guest, creation, commit } = game;
      await runInCanonicalMatchRoom(room, async (instance) => {
        const { reactions } = instance as unknown as {
          reactions: ReactionChannel;
        };
        const prepare = reactions.prepareSnapshot.bind(reactions);
        const preparations = vi
          .spyOn(reactions, "prepareSnapshot")
          .mockImplementationOnce(async (...args) => {
            const initial = await prepare(...args);
            if (accepted) {
              unwrapMatchStateWireFixture(
                await instance.createCanonicalMatch(creation(guest)),
              );
              await commit(guest);
              await instance.notifySessionCommitted(inviteId);
            }
            return initial;
          });
        const response = await instance.fetch(gameRoomRequest(game));
        const frames = await readInitialFrames(response);
        const match = frames.find((frame) => frame.channel === "matches");
        const reaction = frames.find((frame) => frame.channel === "reaction");
        if (match?.message.type !== "snapshot")
          throw new Error("missing match snapshot");
        expect(match.message.snapshot.guestMatch).toEqual(
          accepted ? expect.objectContaining({ emojiId: 2 }) : null,
        );
        if (reaction?.message.type !== "snapshot")
          throw new Error("missing reaction snapshot");
        expect(
          Object.keys(reaction.message.presentation.players).sort(),
        ).toEqual(accepted ? [host, guest].sort() : [host]);
        if (accepted)
          expect(reaction.message.presentation.players[guest]?.revision).toBe(
            0,
          );
        expect(preparations).toHaveBeenCalledTimes(accepted ? 2 : 1);
      });
    },
  );

  it("does not publish a staged rematch side to a spectator when another socket joins mid-transition", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const game = await proposedRematch();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { room, inviteId, matchId, db, guest, creation, commit } = game;
    const first = acceptGameSocket(
      await room.fetch(gameRoomRequest(game, spectator)),
    );
    await vi.waitFor(() => expect(first.frames).toHaveLength(4));
    const matches = () =>
      first.frames
        .filter((frame) => frame.channel === "matches")
        .flatMap(({ message }) =>
          message.type === "snapshot" ? [message.snapshot] : [],
        );
    const [baseline] = matches();
    expect(baseline?.guestMatch).toBeNull();
    const reaction = first.frames.find((frame) => frame.channel === "reaction");
    if (reaction?.message.type !== "snapshot")
      throw new Error("missing reaction snapshot");
    expect(Object.keys(reaction.message.presentation.players)).toEqual([
      game.host,
    ]);
    await runInCanonicalMatchRoom(room, async (instance, state) => {
      const { matchSync } = instance as unknown as { matchSync: MatchSyncRoom };
      const read = matchSync.read.bind(matchSync);
      vi.spyOn(matchSync, "read").mockImplementationOnce(async (...args) => {
        await beginAcceptance(db, inviteId);
        unwrapMatchStateWireFixture(
          await instance.createCanonicalMatch(creation(guest)),
        );
        return read(...args);
      });
      const response = await instance.fetch(gameRoomRequest(game));
      expect(response.status).toBe(503);
      expect(log).not.toHaveBeenCalled();
      expect(response.webSocket).toBeNull();
      await response.arrayBuffer();
      expect(state.getWebSockets()).toHaveLength(1);
      expect(
        await db
          .prepare(
            "SELECT status FROM game_session_transitions_canonical WHERE transition_id = 'transition'",
          )
          .first("status"),
      ).toBe("pending");
      const stored = state.storage.sql
        .exec<{ snapshot_json: string }>(
          "SELECT snapshot_json FROM match_sync_snapshots_canonical WHERE match_id = ?",
          matchId,
        )
        .one();
      expect(JSON.parse(stored.snapshot_json)).toEqual(baseline);
    });
    const flush = async () => {
      const before = first.raw.length;
      first.socket.send(REACTION_HEARTBEAT_REQUEST);
      await vi.waitFor(() =>
        expect(first.raw.slice(before)).toContain(REACTION_HEARTBEAT_RESPONSE),
      );
    };
    await flush();
    expect(matches()).toHaveLength(1);
    await commit(
      guest,
      db.prepare(
        "UPDATE game_session_transitions_canonical SET status = 'completed', updated_at_ms = 2 WHERE transition_id = 'transition'",
      ),
      db.prepare(
        "DELETE FROM game_session_transition_resources_canonical WHERE transition_id = 'transition'",
      ),
    );
    await room.notifySessionCommitted(inviteId);
    await flush();
    expect(matches()).toHaveLength(2);
    expect(matches()[1]).toMatchObject({
      guestMatch: { emojiId: 2 },
      revision: baseline!.revision + 1,
    });
    const done = closed(first.socket);
    first.socket.close(1000);
    await done;
    await runInCanonicalMatchRoom(room, (_instance, state) => {
      expect(state.getWebSockets()).toHaveLength(0);
    });
  });

  it("rejects malformed, stale, mismatched or expired admissions before accepting a socket", async () => {
    const fixture = await gameSocketFixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { room, matchId } = fixture;
    const cases: [Record<string, string | null>, number][] = [
      [{ "Sec-WebSocket-Protocol": "mons-reactions-v2" }, 400],
      [{ "X-Mons-Game-Invite": "%" }, 400],
      [{ "X-Mons-Game-Invite": "other", "X-Mons-Game-Match": "other" }, 400],
      [{ "X-Mons-Game-Match": "other" }, 400],
      [{ "X-Mons-Game-Match": matchId + "1" }, 404],
      [{ "X-Mons-Game-IP": "x".repeat(65) }, 400],
      [{ "X-Mons-Game-Actor": "guest-login" }, 400],
      [{ "X-Mons-Game-Login": null }, 400],
      [{ "X-Mons-Game-Login": "%" }, 400],
      [{ "X-Mons-Game-Role": "spectator" }, 400],
      [{ "X-Mons-Game-Authenticated": "0" }, 400],
      [{ "X-Mons-Session-Id": null }, 401],
      [{ "X-Mons-Session-Expires-At": "1" }, 401],
      [{ "X-Mons-Game-Guest": "different" }, 403],
      [{ ...spectator, "X-Mons-Game-Host": "different" }, 403],
    ];
    for (const [headers, status] of cases) {
      const response = await room.fetch(gameRoomRequest(fixture, headers));
      expect(response.status, JSON.stringify(headers)).toBe(status);
      expect(response.webSocket).toBeNull();
      await response.arrayBuffer();
    }
    expect(
      await runInCanonicalMatchRoom(
        room,
        (_instance, state) => state.getWebSockets().length,
      ),
    ).toBe(0);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["current", "invalidated"] as const)(
    "admits once during repeated unchanged metadata reads with %s wagers",
    async (wagers) => {
      const game = await gameSocketFixture();
      await runInCanonicalMatchRoom(game.room, async (instance) => {
        const runtime = instance as unknown as {
          inviteChannels: InviteChannelsRoom;
          wagerReader: (id: string) => Promise<WagerStateSnapshot[]>;
        };
        const { inviteChannels } = runtime;
        const reads = vi.spyOn(runtime, "wagerReader");
        const finalize =
          inviteChannels.finalizeGameAdmission.bind(inviteChannels);
        const attempts = vi
          .spyOn(inviteChannels, "finalizeGameAdmission")
          .mockImplementation(async (inviteId, accept) => {
            if (wagers === "invalidated") inviteChannels.invalidateWagers();
            let finished = false;
            const poll = async () => {
              for (let i = 0; i < 20 && !finished; i++) {
                await inviteChannels.readMetadata(inviteId);
              }
            };
            const polling = poll();
            try {
              return await finalize(inviteId, accept);
            } finally {
              finished = true;
              await polling;
            }
          });
        const frames = await readInitialFrames(
          await instance.fetch(gameRoomRequest(game)),
        );
        expect(
          frames.find((frame) => frame.channel === "metadata"),
        ).toMatchObject({
          message: { snapshot: { revision: 1 } },
        });
        expect(attempts).toHaveBeenCalledTimes(1);
        expect(reads).toHaveBeenCalledTimes(wagers === "current" ? 1 : 2);
      });
    },
  );

  it("rejects a spectator when a queued metadata read removes the guest during finalization", async () => {
    const game = await gameSocketFixture();
    await runInCanonicalMatchRoom(game.room, async (instance, state) => {
      const runtime = instance as unknown as {
        inviteChannels: InviteChannelsRoom;
        inviteReader: () => Promise<unknown>;
      };
      const { inviteChannels } = runtime;
      const finalize =
        inviteChannels.finalizeGameAdmission.bind(inviteChannels);
      vi.spyOn(inviteChannels, "finalizeGameAdmission").mockImplementationOnce(
        async (inviteId, accept) => {
          runtime.inviteReader = async () => ({
            ...game.invite,
            guestId: null,
          });
          const [response] = await Promise.all([
            finalize(inviteId, accept),
            inviteChannels.readMetadata(inviteId),
          ]);
          return response;
        },
      );
      const response = await instance.fetch(gameRoomRequest(game, spectator));
      expect(response.status).toBe(403);
      expect(state.getWebSockets()).toHaveLength(0);
      await response.arrayBuffer();
    });
  });

  it.each(["initial", "invalidated", "cached"] as const)(
    "reports a failed %s wager read and admits the next healthy connection",
    async (read) => {
      const game = await gameSocketFixture();
      await runInCanonicalMatchRoom(game.room, async (instance, state) => {
        const runtime = instance as unknown as {
          inviteChannels: InviteChannelsRoom;
          wagerReader: (id: string) => Promise<WagerStateSnapshot[]>;
        };
        const { inviteChannels } = runtime;
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        let overlappingReads: InviteWagersReadResult[] = [];
        const reads = vi.spyOn(runtime, "wagerReader");
        if (read !== "initial") {
          reads.mockResolvedValueOnce([]);
          const finalize =
            inviteChannels.finalizeGameAdmission.bind(inviteChannels);
          vi.spyOn(
            inviteChannels,
            "finalizeGameAdmission",
          ).mockImplementationOnce(async (...args) => {
            if (read === "invalidated") inviteChannels.invalidateWagers();
            else {
              overlappingReads = await Promise.all([
                inviteChannels.readWagers(game.inviteId),
                inviteChannels.readWagers(game.inviteId),
              ]);
            }
            return finalize(...args);
          });
        }
        reads.mockRejectedValueOnce(
          Object.assign(new Error("private-wager-data"), {
            name: "private-name",
          }),
        );
        const response = await instance.fetch(gameRoomRequest(game));
        expect(response.status).toBe(503);
        expect(await response.text()).toBe("Game socket unavailable");
        const admission = {
          event: "game_socket_admission_failed",
          stage: read === "initial" ? "invite-read" : "finalize",
          reason: "wagers-unavailable",
        };
        if (read === "cached") {
          expect(overlappingReads).toEqual([
            { status: "invalid" },
            { status: "invalid" },
          ]);
          expect(log.mock.calls).toEqual([
            [{ event: "invite_wagers_refresh_failed", phase: "read" }],
            [admission],
          ]);
        } else expect(log.mock.calls).toEqual([[admission]]);
        log.mockClear();
        expect(state.getWebSockets()).toHaveLength(0);
        expect(reads).toHaveBeenCalledTimes(read === "initial" ? 1 : 2);
        await readInitialFrames(await instance.fetch(gameRoomRequest(game)));
        expect(log).not.toHaveBeenCalled();
      });
    },
  );

  it("keeps invalid wagers distinct from storage outages and missing invites", async () => {
    const game = await gameSocketFixture();
    await runInCanonicalMatchRoom(game.room, async (instance, state) => {
      const runtime = instance as unknown as {
        inviteReader: () => Promise<unknown>;
        wagerReader: (id: string) => Promise<WagerStateSnapshot[]>;
      };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const reads = vi.spyOn(runtime, "wagerReader");
      reads.mockResolvedValueOnce([
        {
          inviteId: game.inviteId,
          matchId: "invalid/key",
          revision: 1,
          wager: null,
          resolutionMarker: true,
        },
      ]);
      const invalid = await instance.fetch(gameRoomRequest(game));
      expect(invalid.status).toBe(409);
      await invalid.arrayBuffer();
      vi.spyOn(runtime, "inviteReader").mockResolvedValueOnce(null);
      reads.mockRejectedValueOnce(new Error("wager-db-offline"));
      const missing = await instance.fetch(gameRoomRequest(game));
      expect(missing.status).toBe(404);
      await missing.arrayBuffer();
      expect(log).not.toHaveBeenCalled();
      expect(state.getWebSockets()).toHaveLength(0);
    });
  });

  it("reports one bounded diagnostic per unexpected failure without exposing admission or error data", async () => {
    const game = await gameSocketFixture();
    await runInCanonicalMatchRoom(game.room, async (instance, state) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const { alarmCoordinator, inviteChannels, matchSync, reactions } =
        instance as unknown as {
          alarmCoordinator: InviteAlarmCoordinator;
          inviteChannels: InviteChannelsRoom;
          matchSync: MatchSyncRoom;
          reactions: ReactionChannel;
        };
      const failure = Object.assign(new Error("private-payload"), {
        name: "private-name",
        cause: new Error("private-cause"),
      });
      const expectFailure = async (stage: string, reason = "unexpected") => {
        const response = await instance.fetch(gameRoomRequest(game));
        expect(response.status).toBe(503);
        expect(await response.text()).toBe("Game socket unavailable");
        expect(log.mock.calls).toEqual([
          [{ event: "game_socket_admission_failed", stage, reason }],
        ]);
        log.mockClear();
        expect(state.getWebSockets()).toHaveLength(0);
      };
      vi.spyOn(alarmCoordinator, "schedule").mockRejectedValueOnce(failure);
      await expectFailure("setup");
      const read = vi.spyOn(inviteChannels, "readGameWagers");
      read.mockRejectedValueOnce(failure);
      await expectFailure("invite-read");
      read.mockRejectedValueOnce(new ApplicationDataUnavailable());
      await expectFailure("invite-read", "application-unavailable");
      vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(failure);
      await expectFailure("invite-read", "wagers-unavailable");
      const { snapshots } = inviteChannels as unknown as {
        snapshots: { readWagers(): unknown };
      };
      vi.spyOn(snapshots, "readWagers").mockImplementationOnce(() => {
        throw failure;
      });
      await expectFailure("invite-read", "wagers-unavailable");
      vi.spyOn(matchSync, "read").mockRejectedValueOnce(failure);
      await expectFailure("match-refresh");
      const finalize = vi.spyOn(inviteChannels, "finalizeGameAdmission");
      finalize.mockRejectedValueOnce(failure);
      await expectFailure("finalize");
      const prepare = vi.spyOn(reactions, "prepareSnapshot");
      const original = await reactions.prepareSnapshot(
        game.inviteId,
        game.matchId,
        [game.invite.hostId, game.invite.guestId!],
        true,
      );
      prepare.mockResolvedValueOnce({
        ...original,
        snapshot: () => {
          throw failure;
        },
      });
      await expectFailure("reaction-snapshot");
      vi.spyOn(state, "acceptWebSocket").mockImplementationOnce(() => {
        throw failure;
      });
      await expectFailure("upgrade");
      prepare
        .mockClear()
        .mockResolvedValue({ ...original, actorUids: [game.invite.hostId] });
      await expectFailure("appearance-coverage", "retry-exhausted");
      expect(prepare).toHaveBeenCalledTimes(3);
      prepare.mockRestore();
      await readInitialFrames(await instance.fetch(gameRoomRequest(game)));
      expect(log).not.toHaveBeenCalled();
    });
  });

  it.each(["invalidated", "refreshed"])(
    "welcomes a new listener with a move committed before acceptance (match %s)",
    async (state) => {
      const game = await gameSocketFixture();
      const { inviteId, matchId, room } = game;
      await runInCanonicalMatchRoom(room, async (instance) => {
        const { inviteChannels } = instance as unknown as {
          inviteChannels: InviteChannelsRoom;
        };
        const finalize =
          inviteChannels.finalizeGameAdmission.bind(inviteChannels);
        const attempts = vi
          .spyOn(inviteChannels, "finalizeGameAdmission")
          .mockImplementationOnce(async (...args) => {
            const result = unwrapMatchStateWireFixture(
              await instance.submitCanonicalMove({
                inviteId,
                matchId,
                epoch: 2,
                playerId: game.invite.hostId,
                opponentId: game.invite.guestId,
                previousFlatMovesString: "",
                flatMovesString: classic.first.input,
                fen: classic.first.fen,
              }),
            );
            expect(result).toMatchObject({ outcome: "applied" });
            if (state === "refreshed")
              await instance.readMatches(inviteId, matchId);
            return finalize(...args);
          });
        const frames = await readInitialFrames(
          await instance.fetch(gameRoomRequest(game)),
        );
        expect(
          frames.find((frame) => frame.channel === "matches"),
        ).toMatchObject({
          message: {
            snapshot: {
              hostMatch: {
                fen: classic.first.fen,
                flatMovesString: classic.first.input,
              },
            },
          },
        });
        expect(attempts).toHaveBeenCalledTimes(state === "refreshed" ? 1 : 2);
      });
    },
  );

  it.each([
    { phase: "initial", age: MATCH_SYNC_REFRESH_MS },
    { phase: "final", age: MATCH_SYNC_REFRESH_MS + 500 },
  ])(
    "sends the current timer when the cached match expires during the $phase wager read",
    async ({ phase, age }) => {
      const game = await gameSocketFixture();
      const { inviteId, matchId, room } = game;
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      await runInCanonicalMatchRoom(room, async (instance) => {
        const runtime = instance as unknown as {
          inviteChannels: InviteChannelsRoom;
          wagerReader: (id: string) => Promise<WagerStateSnapshot[]>;
        };
        const { inviteChannels, wagerReader } = runtime;
        const delayedRead = async (id: string) => {
          if (phase === "initial")
            await instance.readMatches(inviteId, matchId);
          unwrapMatchStateWireFixture(
            await instance.applyCanonicalMatchEventEffects(
              matchEventEffectsFixture({
                inviteId,
                epoch: 2,
                operationId: "deferred-timer",
                terminalTimers: [{ matchId, playerId: game.invite.hostId }],
              }),
              { deferNotifications: true },
            ),
          );
          clock.mockReturnValue(now + age);
          return wagerReader(id);
        };
        const reads = vi.spyOn(runtime, "wagerReader");
        if (phase === "initial") {
          reads.mockImplementationOnce(delayedRead);
        } else {
          const finalize =
            inviteChannels.finalizeGameAdmission.bind(inviteChannels);
          vi.spyOn(
            inviteChannels,
            "finalizeGameAdmission",
          ).mockImplementationOnce(async (...args) => {
            reads.mockImplementationOnce(delayedRead);
            const [, response] = await Promise.all([
              inviteChannels.readWagers(inviteId),
              finalize(...args),
            ]);
            return response;
          });
        }
        const frames = await readInitialFrames(
          await instance.fetch(gameRoomRequest(game)),
        );
        expect(
          frames.find((frame) => frame.channel === "matches"),
        ).toMatchObject({
          message: { snapshot: { hostMatch: { timer: MATCH_TIMER_TERMINAL } } },
        });
      });
    },
  );

  it("rechecks the paired identities after an invalidation while reading the match", async () => {
    const fixture = await gameSocketFixture();
    const { room, invite } = fixture;
    await runInCanonicalMatchRoom(room, async (instance, state) => {
      const runtime = instance as unknown as {
        inviteReader: () => Promise<unknown>;
        inviteChannels: { invalidate(): void };
        matchSync: {
          read: (
            id: string,
            matchId: string,
            force: boolean,
          ) => Promise<unknown>;
        };
      };
      const read = runtime.matchSync.read.bind(runtime.matchSync);
      vi.spyOn(runtime.matchSync, "read").mockImplementationOnce(
        async (...args) => {
          const result = await read(...args);
          runtime.inviteReader = async () => ({ ...invite, guestId: null });
          runtime.inviteChannels.invalidate();
          return result;
        },
      );
      const response = await admittedLocalMatchRoom(instance).fetch(
        gameRoomRequest(fixture, spectator),
      );
      expect(response.status).toBe(403);
      expect(state.getWebSockets()).toHaveLength(0);
      expect(
        state.storage.sql
          .exec(
            "SELECT * FROM match_sync_snapshots_canonical WHERE next_at_ms IS NOT NULL",
          )
          .toArray(),
      ).toHaveLength(0);
    });
  });

  it("keeps a single hibernating attachment, charges every channel and expires only the participant", async () => {
    const fixture = await gameSocketFixture();
    const { room } = fixture;
    const expiry = Date.now() + 300_000;
    const participant = acceptGameSocket(
      await room.fetch(
        gameRoomRequest(fixture, {
          "X-Mons-Session-Expires-At": String(expiry),
        }),
      ),
    );
    const watching = acceptGameSocket(
      await room.fetch(gameRoomRequest(fixture, spectator)),
    );
    await vi.waitFor(() => {
      expect(participant.frames).toHaveLength(4);
      expect(watching.frames).toHaveLength(4);
    });
    await evictCanonicalMatchRoom(room);
    await runInCanonicalMatchRoom(room, (_instance, state) => {
      expect(state.getWebSockets()).toHaveLength(2);
      for (const socket of state.getWebSockets()) {
        const value = decodeSocketAttachment(socket.deserializeAttachment());
        if (value?.channel !== "game")
          throw new Error("expected game attachment");
        const tags = state.getTags(socket);
        expect(tags.length).toBeLessThanOrEqual(10);
        for (const channel of [
          "matches",
          "wagers",
          "metadata",
          "reaction",
        ] as const) {
          for (const tag of admissionSocketTags(
            channel,
            value.role,
            "192.0.2.1",
          )) {
            if (tag !== "role:spectator") expect(tags).toContain(tag);
          }
        }
        expect(
          decodeSocketAttachment({ ...value, token: "unexpected" }),
        ).toBeNull();
        expect(
          decodeSocketAttachment({ ...value, matchId: "different" }),
        ).toBeNull();
      }
    });
    const expired = closed(participant.socket);
    vi.spyOn(Date, "now").mockReturnValue(expiry);
    participant.socket.send(REACTION_HEARTBEAT_REQUEST);
    expect(await expired).toBe(4001);
    watching.socket.send(REACTION_HEARTBEAT_REQUEST);
    await vi.waitFor(() =>
      expect(watching.raw).toContain(REACTION_HEARTBEAT_RESPONSE),
    );
  });

  it("releases host capacity after partially sent game welcomes", async () => {
    const game = await gameSocketFixture();
    const { room } = game;
    vi.spyOn(console, "error").mockImplementation(() => {});
    let failures = 0;
    await expectFailedHostWelcomes(
      room,
      () => gameRoomRequest(game),
      "Game socket unavailable",
      (socket) => {
        const send = socket.send.bind(socket);
        vi.spyOn(socket, "send")
          .mockImplementationOnce(send)
          .mockImplementationOnce(() => {
            failures++;
            throw new Error("welcome-interrupted");
          });
      },
    );
    expect(failures).toBe(MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT);
    const frames = await readInitialFrames(
      await room.fetch(gameRoomRequest(game)),
    );
    expect(frames.map(({ channel }) => channel)).toEqual([
      "metadata",
      "matches",
      "wagers",
      "reaction",
    ]);
  });

  it("enforces host and spectator IP limits even when several connections race", async () => {
    const fixture = await gameSocketFixture();
    const { room } = fixture;
    const limit = MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT;
    for (let i = 0; i < limit - 1; i++)
      acceptGameSocket(await room.fetch(gameRoomRequest(fixture)));
    const responses = await Promise.all(
      [0, 1].map(() => room.fetch(gameRoomRequest(fixture))),
    );
    for (const response of responses) {
      if (response.status === 101) acceptGameSocket(response);
      else await response.arrayBuffer();
    }
    expect(responses.map((response) => response.status).sort()).toEqual([
      101, 429,
    ]);
    const burst = await Promise.all(
      Array.from({ length: MAX_INVITE_REACTION_SPECTATORS_PER_IP }, () =>
        room.fetch(gameRoomRequest(fixture, spectator)),
      ),
    );
    for (const response of burst) acceptGameSocket(response);
    const limited = await room.fetch(gameRoomRequest(fixture, spectator));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    await limited.arrayBuffer();
    acceptGameSocket(
      await room.fetch(
        gameRoomRequest(fixture, {
          ...spectator,
          "X-Mons-Game-IP": "192.0.2.2",
        }),
      ),
    );
  });

  it("allows independent wager refreshes while presentation registration is pending", async () => {
    const fixture = await gameSocketFixture();
    await runInCanonicalMatchRoom(fixture.room, async (instance) => {
      const room = admittedLocalMatchRoom(instance);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const { reactions } = instance as unknown as {
        reactions: { prepareSnapshot(): Promise<never> };
      };
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<never>();
      vi.spyOn(reactions, "prepareSnapshot").mockImplementationOnce(() => {
        started.resolve();
        return release.promise;
      });
      const admission = room.fetch(gameRoomRequest(fixture));
      await started.promise;
      try {
        const wagers = await room.readWagers(fixture.inviteId);
        expect(wagers.status).toBe("ok");
      } finally {
        release.reject(new Error("registration-unavailable"));
      }
      expect((await admission).status).toBe(503);
      expect(log.mock.calls).toEqual([
        [
          {
            event: "game_socket_admission_failed",
            stage: "appearance-registration",
            reason: "unexpected",
          },
        ],
      ]);
    });
  });

  it("preserves a joining session's expiry when the previous repair alarm fires during admission", async () => {
    const game = await gameSocketFixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const viewer = acceptGameSocket(
      await game.room.fetch(gameRoomRequest(game, spectator)),
    );
    await runInCanonicalMatchRoom(game.room, async (instance, state) => {
      const due = await state.storage.getAlarm();
      if (due === null) throw new Error("missing-repair-alarm");
      const expiry = due + 1_800;
      clock.mockReturnValue(due - 200);
      const { reactions } = instance as unknown as {
        reactions: ReactionChannel;
      };
      const prepare = reactions.prepareSnapshot.bind(reactions);
      vi.spyOn(reactions, "prepareSnapshot").mockImplementationOnce(
        async (...args) => {
          clock.mockReturnValue(due);
          await state.storage.deleteAlarm();
          await instance.alarm();
          return prepare(...args);
        },
      );
      const response = await instance.fetch(
        gameRoomRequest(game, {
          "X-Mons-Session-Expires-At": String(expiry),
        }),
      );
      expect(response.status).toBe(101);
      const socket = response.webSocket!;
      socket.accept();
      try {
        expect(await state.storage.getAlarm()).toBe(expiry);
        const expired = closed(socket);
        clock.mockReturnValue(expiry);
        await state.storage.deleteAlarm();
        await instance.alarm();
        expect(await expired).toBe(4001);
      } finally {
        socket.close(1000);
      }
    });
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("uses the first session expiry as a deadline and clears repair work once idle", async () => {
    const fixture = await gameSocketFixture();
    const { room } = fixture;
    const expiry = Date.now() + 2000;
    const client = acceptGameSocket(
      await room.fetch(
        gameRoomRequest(fixture, {
          "X-Mons-Session-Expires-At": String(expiry),
        }),
      ),
    );
    const expired = closed(client.socket);
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBe(expiry);
    vi.spyOn(Date, "now").mockReturnValue(expiry);
    expect(await runCanonicalMatchAlarm(room)).toBe(true);
    expect(await expired).toBe(4001);
    await runInCanonicalMatchRoom(room, (_instance, state) => {
      expect(
        state.storage.sql
          .exec(
            "SELECT * FROM match_sync_snapshots_canonical WHERE next_at_ms IS NOT NULL",
          )
          .toArray(),
      ).toHaveLength(0);
      expect(
        state.storage.sql
          .exec("SELECT * FROM invite_refresh_schedule_canonical")
          .toArray(),
      ).toHaveLength(0);
    });
  });

  it("ends public delivery when a paired invite becomes pending", async () => {
    const fixture = await gameSocketFixture();
    const { room, inviteId, env, invite } = fixture;
    const client = acceptGameSocket(
      await room.fetch(gameRoomRequest(fixture, spectator)),
    );
    await vi.waitFor(() => expect(client.frames).toHaveLength(4));
    const ended = closed(client.socket);
    await env.PROFILE_GAMES_DB.prepare(
      "UPDATE invite_sources_canonical SET source_json = ?, revision = revision + 1 WHERE invite_id = ?",
    )
      .bind(JSON.stringify({ ...invite, guestId: null }), inviteId)
      .run();
    await room.readMetadata(inviteId);
    expect(await ended).toBe(1008);
    expect(client.frames).toHaveLength(4);
  });
});
