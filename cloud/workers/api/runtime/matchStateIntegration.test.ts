import { classic } from "./roundFixture.ts";
import { manaTurn } from "../../../../test/fixtures/completedMatchPair.mjs";
import {
  evictCanonicalMatchRoom as evictDurableObject,
  runCanonicalMatchAlarm as runDurableObjectAlarm,
} from "./canonicalMatchTestFixture.ts";
import { matchEventEffectsFixture } from "./canonicalMatchTestFixture.ts";
import { seedRetainedMatchState } from "./retainedMatchStateFixture.ts";
import { admittedApplicationRoom } from "./applicationRoomFixture.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import { canonicalMatchStateJson } from "../src/matchStateLogic.ts";
import { sha256Hex } from "../src/canonicalJson.ts";
import {
  runInCanonicalMatchRoom as runInDurableObject,
  runInCanonicalMatchWriterFixture,
  canonicalMatchRpc as getMatchStateRpc,
} from "./canonicalMatchTestFixture.ts";
import {
  matchRecordFixture,
  matchDocumentFixture,
} from "../test/matchRecordFixture.ts";
import { unwrapMatchStateWireFixture } from "../test/matchRecordFixture.ts";
import { env } from "cloudflare:workers";

import { afterEach, describe, expect, it, vi } from "vitest";
import { Game } from "mons-rules";
import {
  formatMatchTimer,
  MATCH_TIMER_DURATION_MS,
  MATCH_TIMER_TERMINAL,
} from "@mons/shared/timers";
import { MATCH_SYNC_SOCKET_PROTOCOL } from "@mons/shared/match-sync";
import type { InviteReactions } from "../src/inviteReactions.ts";
import type {
  MatchStateEffect,
  MatchStateSyncReadRequest,
  MatchStateSyncReadResult,
} from "../src/matchStateTypes.ts";

import { resolveMatchTimerGame } from "../src/matchTimer.ts";
import { socketTestSessionHeaders } from "../test/socketTestSession.ts";
import { AuthApiFailure } from "../src/authErrors.ts";
import type { MatchStateStore } from "../src/matchStateStore.ts";
import {
  MATCH_SYNC_REPAIR_MS,
  type MatchSyncRoom,
} from "../src/matchSyncRoom.ts";
import type { InviteChannelsRoom } from "../src/inviteChannelsRoom.ts";

type Room = DurableObjectStub<InviteReactions>;
const rooms: Room[] = [];
const sockets: WebSocket[] = [];
const match = matchDocumentFixture({
  version: 2,
  color: "white",
  emojiId: 1,
  aura: "none" as const,
  gameVariant: "Classic",
  fen: new Game().toFen(),
  status: "",
  flatMovesString: "",
  timer: "",
});

async function installMetadata(room: Room) {
  await runInDurableObject(room, (instance) => {
    const target = instance as unknown as {
      inviteReader: () => Promise<unknown>;
    };
    target.inviteReader = async () =>
      inviteDocumentFixture({
        hostId: "host-login",
        guestId: "guest-login",
        hostColor: "white",
      });
  });
}

async function fixture(
  host: typeof match = match,
  guest: typeof match = { ...match, color: "black" },
) {
  const inviteId = `canonical-room-${crypto.randomUUID()}`;
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  rooms.push(room);
  await installMetadata(room);
  const input = {
    inviteId,
    epoch: 2,
    records: [
      {
        matchId: inviteId,
        playerId: "host-login",
        marker: "host-created",
        value: host,
      },
      {
        matchId: inviteId,
        playerId: "guest-login",
        marker: "guest-created",
        value: guest,
      },
    ],
  };
  return { room, rpc: getMatchStateRpc(env, inviteId), inviteId, input };
}

async function createMatches(
  input: Awaited<ReturnType<typeof fixture>>["input"],
) {
  const rpc = getMatchStateRpc(env, input.inviteId);
  return unwrapMatchStateWireFixture(await rpc.createCanonicalMatch(input));
}

function move(inviteId: string) {
  return {
    epoch: 2,
    inviteId,
    matchId: inviteId,
    playerId: "host-login",
    opponentId: "guest-login",
    previousFlatMovesString: "",
    flatMovesString: classic.first.input,
    fen: classic.first.fen,
  };
}

async function subscribe(
  room: Room,
  inviteId: string,
  role: "host" | "guest" = "host",
) {
  const admitted = admittedApplicationRoom(room);
  const initial = await admitted.readMatches(inviteId, inviteId);
  if (initial.status !== "ok") throw new Error("missing-fixture");
  const response = await admitted.fetch(
    new Request("https://room.internal/matches/socket", {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": MATCH_SYNC_SOCKET_PROTOCOL,
        "X-Mons-Match-Invite": inviteId,
        "X-Mons-Match-Match": inviteId,
        "X-Mons-Match-Role": role,
        "X-Mons-Match-Actor": `${role}-login`,
        "X-Mons-Match-IP": "192.0.2.1",
        "X-Mons-Match-Revision": String(initial.snapshot.revision),
        "X-Mons-Match-Protected": "0",
        "X-Mons-Match-Authenticated": "1",
        ...socketTestSessionHeaders(),
      },
    }),
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  sockets.push(socket);
  const messages: unknown[] = [];
  const next = Promise.withResolvers<unknown>();
  const welcome = Promise.withResolvers<unknown>();
  socket.addEventListener("message", ({ data }) => {
    const message: unknown = JSON.parse(String(data));
    messages.push(message);
    if (messages.length === 1) welcome.resolve(message);
    else next.resolve(message);
  });
  socket.accept();
  expect(await welcome.promise).toMatchObject({
    type: "snapshot",
    snapshot: { revision: initial.snapshot.revision },
  });
  return { socket, initial, messages, next: next.promise };
}

async function close(socket: WebSocket) {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    socket.addEventListener("close", () => resolve(), { once: true });
    socket.close(1000, "Test complete");
    if (socket.readyState === WebSocket.CLOSED) resolve();
  });
}

afterEach(async () => {
  await Promise.all(sockets.splice(0).map(close));
  await Promise.all(
    rooms
      .splice(0)
      .map((room) =>
        runInDurableObject(room, (_instance, state) =>
          state.storage.deleteAlarm(),
        ),
      ),
  );
  vi.restoreAllMocks();
});

describe("canonical match room integration", () => {
  it("recovers an unacknowledged result on reconnect without a command replay", async () => {
    // Keep the completion alarm from starting its own writer while we check the reconnect writer.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { room, inviteId, input } = await fixture();
    await createMatches(input);
    await runInCanonicalMatchWriterFixture(room, (_, { storage }) => {
      storage.sql.exec(
        "UPDATE match_state_records_canonical SET value_json = json_set(value_json, '$.status', 'surrendered') WHERE match_id = ? AND player_id = ?",
        inviteId,
        "guest-login",
      );
      storage.sql.exec(
        "UPDATE match_state_revisions_canonical SET revision = 2 WHERE match_id = ?",
        inviteId,
      );
    });
    await evictDurableObject(room);
    await installMetadata(room);
    const read = await admittedApplicationRoom(room).readMatches(
      inviteId,
      inviteId,
    );
    expect(read).toMatchObject({
      status: "ok",
      snapshot: { guestMatch: { status: "surrendered" } },
    });
    await runInDurableObject(room, (_, { storage }) => {
      expect(
        storage.sql.exec("SELECT * FROM match_completions_canonical").one(),
      ).toMatchObject({
        revision: 2,
        winner_uid: "host-login",
        loser_uid: "guest-login",
      });
      expect(
        storage.sql
          .exec("SELECT count(*) AS n FROM timer_handoff_writers")
          .one().n,
      ).toBe(0);
    });
  });

  it("preserves mutation notification targets and synchronous ordering", async () => {
    const { room, inviteId, input } = await fixture();
    await runInDurableObject(room, async (instance) => {
      const target = instance as unknown as {
        matchState: MatchStateStore;
        matchSync: MatchSyncRoom;
        inviteChannels: InviteChannelsRoom;
      };
      const events: string[] = [];
      const mutated = <T>(value: T): T => {
        events.push("mutation");
        return value;
      };
      vi.spyOn(target.inviteChannels, "pinInvite").mockImplementation((id) => {
        expect(id).toBe(inviteId);
        events.push("pin");
      });
      const notify = vi
        .spyOn(target.matchSync, "notify")
        .mockImplementation(async () => {
          events.push("notify");
        });
      const publish = vi
        .spyOn(target.matchSync, "publishMove")
        .mockImplementation(async () => {
          events.push("publish");
        });
      const creation = {
        records: [],
        changedMatchIds: [inviteId, `${inviteId}1`],
      };
      const surrendered = {
        ok: true as const,
        inviteId,
        matchId: inviteId,
        actorUid: "host-login",
      };
      const moved = { ...surrendered, outcome: "applied" as const };
      const timer = {
        ok: true as const,
        timer: formatMatchTimer(1, 90000),
        duration: MATCH_TIMER_DURATION_MS,
      } as const;
      const claimed = { ok: true as const };
      const applied = { records: [], changedMatchIds: [] };
      vi.spyOn(target.matchState, "createRecords").mockImplementation(
        async () => mutated(creation),
      );
      vi.spyOn(target.matchState, "move").mockImplementation(async () =>
        mutated(moved),
      );
      vi.spyOn(target.matchState, "surrender").mockImplementation(async () =>
        mutated(surrendered),
      );
      vi.spyOn(target.matchState, "startTimer").mockImplementation(async () =>
        mutated(timer),
      );
      vi.spyOn(target.matchState, "claimTimer").mockImplementation(async () =>
        mutated(claimed),
      );
      vi.spyOn(target.matchState, "applyEventEffects").mockImplementation(
        async () => mutated(applied),
      );
      const request = {
        inviteId,
        epoch: 2,
        matchId: inviteId,
        playerId: "host-login",
        opponentId: "guest-login",
      };
      const cases = [
        {
          run: () => instance.createCanonicalMatch(input),
          value: creation,
          ids: creation.changedMatchIds,
          immediate: true,
        },
        {
          run: () =>
            instance.submitCanonicalMove({
              ...request,
              previousFlatMovesString: "",
              flatMovesString: "",
              fen: match.fen,
            }),
          value: moved,
          ids: [inviteId],
          immediate: true,
        },
        {
          run: () => instance.surrenderCanonicalMatch(request),
          value: surrendered,
          ids: [inviteId],
          immediate: true,
        },
        {
          run: () => instance.startCanonicalMatchTimer(request),
          value: timer,
          ids: [inviteId],
          immediate: false,
        },
        {
          run: () => instance.claimCanonicalMatchTimer(request),
          value: claimed,
          ids: [inviteId],
          immediate: false,
        },
        {
          run: () =>
            instance.applyCanonicalMatchEventEffects(
              matchEventEffectsFixture({
                inviteId,
                epoch: 2,
                operationId: "effect",
              }),
            ),
          value: applied,
          ids: [],
          immediate: false,
        },
      ];
      for (const { run, value, ids } of cases) {
        events.length = 0;
        notify.mockClear();
        publish.mockClear();
        const pending = run();

        await expect(pending).resolves.toEqual({ ok: true, value });
        if (value === moved) {
          expect(events).toEqual(["pin", "mutation", "publish"]);
          expect(publish).toHaveBeenCalledExactlyOnceWith(
            inviteId,
            inviteId,
            undefined,
          );
          expect(notify).not.toHaveBeenCalled();
        } else {
          expect(events).toEqual(["pin", "mutation", "notify"]);
          expect(notify).toHaveBeenCalledExactlyOnceWith(inviteId, ids);
          expect(publish).not.toHaveBeenCalled();
        }
      }
    });
  });

  it("serializes mutation failures without notifying subscribers", async () => {
    const { room, inviteId, input } = await fixture();
    await runInDurableObject(room, async (instance) => {
      const target = instance as unknown as {
        matchState: MatchStateStore;
        matchSync: MatchSyncRoom;
      };
      const failure = new AuthApiFailure(
        409,
        "failed-precondition",
        "mutation-conflict",
      );
      vi.spyOn(target.matchState, "createRecords").mockImplementation(
        async () => {
          throw failure;
        },
      );
      vi.spyOn(target.matchState, "startTimer").mockRejectedValue(failure);
      const notify = vi.spyOn(target.matchSync, "notify");
      const expected = {
        ok: false,
        status: 409,
        code: "failed-precondition",
        message: "mutation-conflict",
      };
      expect(await instance.createCanonicalMatch(input)).toEqual(expected);
      expect(
        await instance.startCanonicalMatchTimer({
          inviteId,
          epoch: 2,
          matchId: inviteId,
          playerId: "host-login",
          opponentId: "guest-login",
        }),
      ).toEqual(expected);
      expect(notify).not.toHaveBeenCalled();
    });
  });

  it("keeps invalid mutation inputs inside the RPC error boundary", async () => {
    const { room } = await fixture();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(room, async (instance) => {
      for (const method of [
        instance.createCanonicalMatch,
        instance.prepareExistingRematch,
        instance.submitCanonicalMove,
        instance.surrenderCanonicalMatch,
        instance.startCanonicalMatchTimer,
        instance.claimCanonicalMatchTimer,
        instance.applyCanonicalMatchEventEffects,
      ]) {
        expect(await Reflect.apply(method, instance, [null])).toEqual({
          ok: false,
          status: 503,
          code: "unavailable",
          message: "match-state-unavailable",
        });
      }
    });
  });

  it("returns a committed mutation when subscriber notification fails", async () => {
    const { room, rpc, inviteId, input } = await fixture();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as { matchSync: MatchSyncRoom };
      vi.spyOn(target.matchSync, "notify").mockRejectedValue(
        new Error("notification-failed"),
      );
    });
    const result = unwrapMatchStateWireFixture(
      await rpc.createCanonicalMatch(input),
    );
    expect(result.changedMatchIds).toEqual([inviteId]);
    expect(
      unwrapMatchStateWireFixture(
        await rpc.readCanonicalMatchRecord({
          inviteId,
          epoch: 2,
          matchId: inviteId,
          playerId: "host-login",
        }),
      ),
    ).toEqual({ ...match, sessionCreation: "host-created" });
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: "canonical_match_notification_failed",
      inviteId,
      kind: "Error",
    });
  });

  it.each([false, true])(
    "keeps event receipts compatible when deferred notifications are %s",
    async (deferNotifications) => {
      const { room, rpc, inviteId, input } = await fixture();
      await createMatches(input);
      const notify = vi.fn(async () => {});
      await runInDurableObject(room, (instance) => {
        const target = instance as unknown as {
          matchSync: { notify: typeof notify };
        };
        target.matchSync.notify = notify;
      });
      const effect = matchEventEffectsFixture({
        inviteId,
        epoch: 2,
        operationId: "compatible-event-effect",
        terminalTimers: [{ matchId: inviteId, playerId: "host-login" }],
      });
      const applied = unwrapMatchStateWireFixture(
        await (deferNotifications
          ? rpc.applyCanonicalMatchEventEffects(effect, {
              deferNotifications: true,
            })
          : rpc.applyCanonicalMatchEventEffects(effect)),
      );
      expect(applied.changedMatchIds).toEqual([inviteId]);
      expect(notify).toHaveBeenCalledTimes(deferNotifications ? 0 : 1);
      const receipt = await runInDurableObject(
        room,
        (_instance, state) =>
          state.storage.sql
            .exec<{ payload_json: string }>(
              "SELECT payload_json FROM match_state_event_receipts_canonical WHERE operation_id = ?",
              effect.operationId,
            )
            .one().payload_json,
      );
      expect(JSON.parse(receipt)).toEqual(effect);
      expect(
        unwrapMatchStateWireFixture(
          await rpc.applyCanonicalMatchEventEffects(effect, {
            deferNotifications: !deferNotifications,
          }),
        ).changedMatchIds,
      ).toEqual([]);
      expect(
        await runInDurableObject(
          room,
          (_instance, state) =>
            state.storage.sql
              .exec<{ payload_json: string }>(
                "SELECT payload_json FROM match_state_event_receipts_canonical WHERE operation_id = ?",
                effect.operationId,
              )
              .one().payload_json,
        ),
      ).toBe(receipt);
      expect(
        matchRecordFixture(
          unwrapMatchStateWireFixture(
            await rpc.readCanonicalMatchPair({
              inviteId,
              epoch: 2,
              matchId: inviteId,
              playerId: "host-login",
              opponentId: "guest-login",
            }),
          ).playerMatch,
        )?.timer,
      ).toEqual(MATCH_TIMER_TERMINAL);
    },
  );

  it("replays deployed receipt bytes after eviction and rejects changed payloads", async () => {
    const { room, rpc, inviteId, input } = await fixture({
      ...match,
      timer: MATCH_TIMER_TERMINAL,
    });
    await createMatches(input);
    const operationId = "deployed-event-effect";
    const receipt = canonicalMatchStateJson(
      matchEventEffectsFixture({
        inviteId,
        epoch: 2,
        operationId,
        terminalTimers: [{ matchId: inviteId, playerId: "host-login" }],
      }),
    );
    const operationDigest = await sha256Hex(receipt);
    await runInCanonicalMatchWriterFixture(room, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO match_state_event_receipts_canonical(operation_id, payload_json, operation_digest) VALUES (?, ?, ?)",
        operationId,
        receipt,
        operationDigest,
      );
    });
    const pairRequest = {
      inviteId,
      epoch: 2,
      matchId: inviteId,
      playerId: "host-login",
      opponentId: "guest-login",
    };
    const before = unwrapMatchStateWireFixture(
      await rpc.readCanonicalMatchPair(pairRequest),
    );
    await evictDurableObject(room);
    const effect = matchEventEffectsFixture({
      terminalTimers: [{ playerId: "host-login", matchId: inviteId }],
      operationId,
      inviteId,
      epoch: 2,
    });
    expect(
      unwrapMatchStateWireFixture(
        await rpc.applyCanonicalMatchEventEffects(effect),
      ),
    ).toEqual({ records: [], changedMatchIds: [] });
    expect(
      await rpc.applyCanonicalMatchEventEffects({
        ...effect,
        terminalTimers: [{ playerId: "guest-login", matchId: inviteId }],
      }),
    ).toEqual({
      ok: false,
      status: 409,
      code: "failed-precondition",
      message: "match-state-event-effect-conflict",
    });
    expect(
      unwrapMatchStateWireFixture(
        await rpc.readCanonicalMatchPair(pairRequest),
      ),
    ).toEqual(before);
    expect(
      await runInDurableObject(
        room,
        (_instance, state) =>
          state.storage.sql
            .exec<{ payload_json: string }>(
              "SELECT payload_json FROM match_state_event_receipts_canonical WHERE operation_id = ?",
              operationId,
            )
            .one().payload_json,
      ),
    ).toBe(receipt);
  });

  it("sends a committed move to the opponent before the repair alarm and deduplicates replay", async () => {
    const now = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { room, rpc, inviteId, input } = await fixture();
    await createMatches(input);
    const { initial, next, messages } = await subscribe(
      room,
      inviteId,
      "guest",
    );
    clock.mockReturnValue(now + 250);
    expect(
      unwrapMatchStateWireFixture(
        await rpc.submitCanonicalMove(move(inviteId)),
      ),
    ).toMatchObject({ outcome: "applied" });
    expect(await next).toMatchObject({
      type: "delta",
      baseRevision: initial.snapshot.revision,
      revision: initial.snapshot.revision + 1,
      host: { fen: classic.first.fen, from: 0, append: classic.first.input },
      guest: null,
    });
    await runInDurableObject(room, async (instance, state) => {
      const { matchSync } = instance as unknown as { matchSync: MatchSyncRoom };
      const send = vi.spyOn(state.getWebSockets("channel:matches")[0]!, "send");
      const publish = vi.spyOn(matchSync, "publishMove");
      expect(await instance.submitCanonicalMove(move(inviteId))).toMatchObject({
        ok: true,
        value: { outcome: "already-applied" },
      });
      await publish.mock.results[0]!.value;
      expect(send).not.toHaveBeenCalled();
      expect(await state.storage.getAlarm()).toBe(now + MATCH_SYNC_REPAIR_MS);
      expect(matchSync.nextAlarm()).toBe(now + MATCH_SYNC_REPAIR_MS);
    });
    expect(messages).toHaveLength(2);
  });

  it("checks the live source and revision without reloading either record for consecutive moves", async () => {
    const { room, inviteId, input } = await fixture();
    await createMatches(input);
    const { initial } = await subscribe(room, inviteId);
    await runInDurableObject(room, async (instance, state) => {
      const { matchSync, matchState } = instance as unknown as {
        matchSync: MatchSyncRoom;
        matchState: MatchStateStore;
      };
      const publish = vi.spyOn(matchSync, "publishMove");
      const reads = vi.spyOn(matchState, "readSyncState");
      const exec = vi.spyOn(state.storage.sql, "exec");
      const { guestMatch: white, hostMatch: black } = manaTurn(4);
      for (const [playerId, { fen, flatMovesString }] of [
        ["host-login", white],
        ["guest-login", black],
      ] as const) {
        expect(
          await instance.submitCanonicalMove({
            ...move(inviteId),
            playerId,
            opponentId:
              playerId === "host-login" ? "guest-login" : "host-login",
            flatMovesString,
            fen,
          }),
        ).toEqual({
          ok: true,
          value: {
            ok: true,
            inviteId,
            matchId: inviteId,
            actorUid: playerId,
            outcome: "applied",
          },
        });
        await publish.mock.results.at(-1)!.value;
      }
      expect(reads.mock.results.map(({ value }) => value)).toEqual([
        { status: "unchanged", epoch: input.epoch, revision: 2 },
        { status: "unchanged", epoch: input.epoch, revision: 3 },
      ]);
      expect(
        exec.mock.calls.filter(([sql]) =>
          /^SELECT .* FROM match_state_records_canonical/.test(sql),
        ),
      ).toHaveLength(1);
      const snapshot = await instance.readMatches(inviteId, inviteId);
      expect(snapshot).toMatchObject({
        snapshot: {
          revision: initial.snapshot.revision + 2,
          hostMatch: {
            ...initial.snapshot.hostMatch,
            fen: white.fen,
            flatMovesString: white.flatMovesString,
          },
          guestMatch: {
            ...initial.snapshot.guestMatch,
            fen: black.fen,
            flatMovesString: black.flatMovesString,
          },
        },
      });
      expect(JSON.stringify(snapshot)).not.toContain("sessionCreation");
    });
  });

  it.each(["new", "retained"] as const)(
    "keeps the published move revision after eviction for %s records",
    async (kind) => {
      const { room, rpc, inviteId, input } = await fixture();
      if (kind === "retained") {
        await runInCanonicalMatchWriterFixture(room, (_, state) => {
          seedRetainedMatchState(state.storage, {
            ...input,
            importId: "retained-match",
          });
        });
      } else {
        await createMatches(input);
      }
      const { initial, next, messages } = await subscribe(room, inviteId);
      const revision = initial.snapshot.revision + 1;
      expect(
        unwrapMatchStateWireFixture(
          await rpc.submitCanonicalMove(move(inviteId)),
        ),
      ).toMatchObject({ outcome: "applied" });
      expect(await next).toMatchObject({ type: "delta", revision });

      await evictDurableObject(room);
      await installMetadata(room);
      expect(
        await admittedApplicationRoom(room).readMatches(inviteId, inviteId),
      ).toMatchObject({
        snapshot: {
          revision,
          hostMatch: {
            fen: classic.first.fen,
            flatMovesString: classic.first.input,
          },
        },
      });
      expect(messages).toHaveLength(2);
    },
  );

  it.each(["before", "after"] as const)(
    "respects the terminal revision when a deferred timer update commits %s the move",
    async (order) => {
      const { room, inviteId, input } = await fixture();
      await createMatches(input);
      const { next } = await subscribe(room, inviteId);
      await runInDurableObject(room, async (instance) => {
        const { matchSync, matchState, inviteChannels } =
          instance as unknown as {
            matchSync: MatchSyncRoom;
            matchState: MatchStateStore;
            inviteChannels: InviteChannelsRoom;
          };
        const publish = vi.spyOn(matchSync, "publishMove");
        const reads = vi.spyOn(matchState, "readSyncState");
        const changeTimer = async () =>
          unwrapMatchStateWireFixture(
            await instance.applyCanonicalMatchEventEffects(
              matchEventEffectsFixture({
                inviteId,
                epoch: input.epoch,
                operationId: "missed-timer-update",
                terminalTimers: [
                  { matchId: inviteId, playerId: "guest-login" },
                ],
              }),
              { deferNotifications: true },
            ),
          );
        if (order === "before") await changeTimer();
        else {
          const read = inviteChannels.readMetadata.bind(inviteChannels);
          vi.spyOn(inviteChannels, "readMetadata").mockImplementationOnce(
            async (...args) => {
              await changeTimer();
              return read(...args);
            },
          );
        }
        const outcome = await instance.submitCanonicalMove(move(inviteId));
        if (order === "before") {
          expect(outcome).toMatchObject({
            ok: false,
            status: 409,
            message: "match-move-finished",
          });
          expect(publish).not.toHaveBeenCalled();
          await instance.notifyMatchesChanged(inviteId, [inviteId]);
          return;
        }
        expect(outcome).toMatchObject({
          ok: true,
          value: { outcome: "applied" },
        });
        await publish.mock.results[0]!.value;
        expect(reads.mock.calls[0]![0].knownRevision).toBe(2);
        expect(reads.mock.results[0]!.value).toMatchObject({
          status: "changed",
          revision: 3,
        });
      });
      expect(await next).toMatchObject({
        type: "snapshot",
        snapshot: {
          revision: 2,
          hostMatch: {
            fen: order === "before" ? match.fen : classic.first.fen,
          },
          guestMatch: { timer: MATCH_TIMER_TERMINAL },
        },
      });
    },
  );

  it("returns a committed move while delivery is blocked and repairs a failed push after eviction", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { room, inviteId, input } = await fixture();
    await createMatches(input);
    const { socket, next, messages } = await subscribe(room, inviteId, "guest");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(room, async (instance, state) => {
      const { matchSync, inviteChannels } = instance as unknown as {
        matchSync: MatchSyncRoom;
        inviteChannels: InviteChannelsRoom;
      };
      const blocked = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const failure = new Error("metadata-offline");
      vi.spyOn(inviteChannels, "readMetadata").mockImplementationOnce(
        async () => {
          started.resolve();
          await blocked.promise;
          throw failure;
        },
      );
      const publish = vi.spyOn(matchSync, "publishMove");
      const submitted = instance.submitCanonicalMove(move(inviteId));
      try {
        await started.promise;
        expect(await submitted).toMatchObject({
          ok: true,
          value: { outcome: "applied" },
        });
        expect(await state.storage.getAlarm()).toBe(
          Date.now() + MATCH_SYNC_REPAIR_MS,
        );
      } finally {
        blocked.resolve();
      }
      await expect(publish.mock.results[0]!.value).rejects.toBe(failure);
      expect(await state.storage.getAlarm()).toBe(Date.now());
    });
    expect(log).toHaveBeenCalledWith({
      event: "canonical_match_notification_failed",
      inviteId,
      kind: "Error",
    });
    expect(messages).toHaveLength(1);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    await evictDurableObject(room);
    await installMetadata(room);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(await next).toMatchObject({
      type: "delta",
      baseRevision: 1,
      revision: 2,
      host: { fen: classic.first.fen, append: classic.first.input },
    });
  });

  it("invalidates an unsubscribed match without starting a refresh or alarm", async () => {
    const { room, inviteId, input } = await fixture();
    await createMatches(input);
    await runInDurableObject(room, async (instance, state) => {
      const { inviteChannels } = instance as unknown as {
        inviteChannels: InviteChannelsRoom;
      };
      expect(await instance.readMatches(inviteId, inviteId)).toMatchObject({
        snapshot: { revision: 1 },
      });
      const read = vi.spyOn(inviteChannels, "readMetadata");
      expect(await instance.submitCanonicalMove(move(inviteId))).toMatchObject({
        ok: true,
        value: { outcome: "applied" },
      });
      expect(read).not.toHaveBeenCalled();
      expect(await state.storage.getAlarm()).toBeNull();
      expect(await instance.readMatches(inviteId, inviteId)).toMatchObject({
        snapshot: { revision: 2, hostMatch: { fen: classic.first.fen } },
      });
    });
  });

  it("repairs deferred event effects when the post-commit notification is lost", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { room, rpc, inviteId, input } = await fixture();
    await createMatches(input);
    const {
      initial,
      socket,
      messages,
      next: repaired,
    } = await subscribe(room, inviteId);
    unwrapMatchStateWireFixture(
      await rpc.applyCanonicalMatchEventEffects(
        matchEventEffectsFixture({
          inviteId,
          epoch: 2,
          operationId: "lost-event-notification",
          terminalTimers: [{ matchId: inviteId, playerId: "host-login" }],
        }),
        { deferNotifications: true },
      ),
    );
    expect(messages).toHaveLength(1);
    const alarm = await runInDurableObject(room, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).not.toBeNull();
    expect(alarm).toBe(Date.now());
    clock.mockReturnValue(alarm! + MATCH_SYNC_REPAIR_MS);
    await runDurableObjectAlarm(room);
    expect(await repaired).toMatchObject({
      type: "snapshot",
      snapshot: {
        revision: initial.snapshot.revision + 1,
        hostMatch: { timer: MATCH_TIMER_TERMINAL },
      },
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it("merges transactional effect and room alarms without delaying the earlier work", async () => {
    const { room } = await fixture();
    await runInDurableObject(room, async (instance, state) => {
      const target = instance as unknown as {
        alarmCoordinator: {
          schedule: (
            atMs: number,
            transaction?: DurableObjectTransaction,
          ) => Promise<void>;
        };
      };
      const earlier = Date.now() + 1_000;
      const later = earlier + 60_000;
      await Promise.all([
        target.alarmCoordinator.schedule(later),
        state.storage.transaction((transaction) =>
          target.alarmCoordinator.schedule(earlier, transaction),
        ),
        target.alarmCoordinator.schedule(later + 60_000),
      ]);
      expect(await state.storage.getAlarm()).toBe(earlier);
    });
  });

  it("keeps empty rooms unavailable and serializes typed failures across RPC", async () => {
    const { rpc, inviteId, input } = await fixture();
    expect(
      await rpc.readCanonicalMatchRecord({
        inviteId,
        epoch: 2,
        matchId: inviteId,
        playerId: "host-login",
      }),
    ).toEqual({
      ok: false,
      status: 503,
      code: "unavailable",
      message: "match-state-authority-unavailable",
    });
    await createMatches(input);
    expect(
      unwrapMatchStateWireFixture(
        await rpc.readCanonicalMatchPair({
          inviteId,
          epoch: 2,
          matchId: inviteId,
          playerId: "host-login",
          opponentId: "guest-login",
        }),
      ),
    ).toMatchObject({
      playerMatch: { ...match, sessionCreation: "host-created" },
      opponentMatch: { color: "black" },
    });
    expect(
      await rpc.readCanonicalMatchRecord({
        inviteId,
        epoch: 1,
        matchId: inviteId,
        playerId: "host-login",
      }),
    ).toMatchObject({ ok: false, status: 503, code: "unavailable" });
  });

  it("preserves live snapshot revisions and sockets when canonical records are initialized", async () => {
    const { room, rpc, inviteId, input } = await fixture();
    const persistedMatch = matchDocumentFixture(
      JSON.parse(canonicalMatchStateJson(match)),
    );
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as {
        matchSync: {
          readSyncState: (
            input: MatchStateSyncReadRequest,
          ) => Promise<MatchStateSyncReadResult>;
        };
      };
      target.matchSync.readSyncState = async (input) =>
        input.knownRevision === 1
          ? { epoch: input.epoch, revision: 1, status: "unchanged" }
          : {
              epoch: input.epoch,
              revision: 1,
              status: "changed",
              playerMatch: persistedMatch,
              opponentMatch: { ...persistedMatch, color: "black" },
            };
    });
    const { initial, socket } = await subscribe(room, inviteId);
    await createMatches(input);
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as {
        matchSync: {
          readSyncState: (
            input: MatchStateSyncReadRequest,
          ) => MatchStateSyncReadResult | Promise<MatchStateSyncReadResult>;
          dependencies: {
            readSyncState: (
              input: MatchStateSyncReadRequest,
            ) => MatchStateSyncReadResult | Promise<MatchStateSyncReadResult>;
          };
        };
      };
      target.matchSync.readSyncState =
        target.matchSync.dependencies.readSyncState;
    });
    expect(
      await admittedApplicationRoom(room).readMatches(inviteId, inviteId),
    ).toEqual(initial);
    unwrapMatchStateWireFixture(
      await rpc.surrenderCanonicalMatch({
        inviteId,
        matchId: inviteId,
        playerId: "host-login",
        epoch: 2,
      }),
    );
    const changed = await admittedApplicationRoom(room).readMatches(
      inviteId,
      inviteId,
    );
    expect(changed).toMatchObject({
      status: "ok",
      snapshot: {
        revision: initial.snapshot.revision + 1,
        hostMatch: { status: "surrendered" },
      },
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
    await evictDurableObject(room);
    await installMetadata(room);
    expect(
      await admittedApplicationRoom(room).readMatches(inviteId, inviteId),
    ).toEqual(changed);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it("delivers durable timeout effects after eviction with no connected sockets", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const host = { ...match, color: "black" as const };
    const guest = { ...match, color: "white" as const };
    const game = resolveMatchTimerGame(
      { ...host, color: "black" },
      { ...guest, color: "white" },
    );
    host.timer = formatMatchTimer(game.turnNumber, Date.now() - 1_000);
    const { room, rpc, inviteId, input } = await fixture(host, guest);
    await createMatches(input);
    let attempts = 0;
    const failDelivery = async () => {
      attempts++;
      throw new Error("temporary-dispatch-failure");
    };
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as {
        matchEffects: {
          dependencies: {
            deliver: (effect: MatchStateEffect) => Promise<void>;
          };
        };
      };
      target.matchEffects.dependencies.deliver = failDelivery;
    });
    expect(
      unwrapMatchStateWireFixture(
        await rpc.claimCanonicalMatchTimer({
          inviteId,
          epoch: 2,
          matchId: inviteId,
          playerId: "host-login",
          opponentId: "guest-login",
          eventId: "event-one",
        }),
      ),
    ).toEqual({ ok: true });
    expect(attempts).toBe(0);
    expect(
      await runInDurableObject(room, (_instance, state) =>
        state.storage.sql
          .exec<{ attempts: number; completed_at_ms: number | null }>(
            "SELECT attempts, completed_at_ms FROM match_state_effects_canonical",
          )
          .one(),
      ),
    ).toEqual({ attempts: 0, completed_at_ms: null });
    await evictDurableObject(room);
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as {
        matchEffects: {
          dependencies: {
            deliver: (effect: MatchStateEffect) => Promise<void>;
          };
        };
      };
      target.matchEffects.dependencies.deliver = failDelivery;
    });
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(attempts).toBe(1);
    const saved = await runInDurableObject(room, (_instance, state) => ({
      effect: state.storage.sql
        .exec<{
          next_at_ms: number;
          attempts: number;
          completed_at_ms: number | null;
        }>(
          "SELECT next_at_ms, attempts, completed_at_ms FROM match_state_effects_canonical",
        )
        .one(),
      sockets: state.getWebSockets().length,
    }));
    expect(saved.sockets).toBe(0);
    expect(saved.effect).toMatchObject({ attempts: 1, completed_at_ms: null });
    expect(
      unwrapMatchStateWireFixture(
        await rpc.readCanonicalMatchRecord({
          inviteId,
          epoch: 2,
          matchId: inviteId,
          playerId: "host-login",
        }),
      ),
    ).toMatchObject({ timer: MATCH_TIMER_TERMINAL });
    await evictDurableObject(room);
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as {
        matchEffects: {
          dependencies: {
            deliver: (effect: MatchStateEffect) => Promise<void>;
          };
        };
      };
      target.matchEffects.dependencies.deliver = async (effect) => {
        attempts++;
        expect(effect).toMatchObject({
          inviteId,
          matchId: inviteId,
          eventId: "event-one",
          kind: "timer-claimed",
          sourceKey: `timer:${inviteId}:${inviteId}`,
        });
      };
    });
    clock.mockReturnValue(saved.effect.next_at_ms);
    expect(await runDurableObjectAlarm(room)).toBe(true);
    expect(attempts).toBe(2);
    expect(
      await runInDurableObject(room, async (_instance, state) => ({
        effect: state.storage.sql
          .exec<{ next_at_ms: number | null; completed_at_ms: number | null }>(
            "SELECT next_at_ms, completed_at_ms FROM match_state_effects_canonical",
          )
          .one(),
        alarm: await state.storage.getAlarm(),
        pending: state.storage.sql
          .exec("SELECT next_at_ms, attempts FROM match_completions_canonical")
          .one(),
      })),
    ).toMatchObject({
      effect: { next_at_ms: null, completed_at_ms: expect.any(Number) },
      alarm: saved.effect.next_at_ms + 2000,
      pending: { next_at_ms: saved.effect.next_at_ms + 2000, attempts: 2 },
    });
  });
});
