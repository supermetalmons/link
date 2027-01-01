import { enableLegacyMatchSockets } from "./gameSocketFixture.ts";
import { publicMatchFixture } from "../test/matchRecordFixture.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import {
  evictCanonicalMatchRoom as evictDurableObject,
  runCanonicalMatchAlarm as runDurableObjectAlarm,
} from "./canonicalMatchTestFixture.ts";
import { canonicalMatchEnvironment } from "./canonicalMatchTestFixture.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import { socketAdmissionRows } from "./socketWelcomeFixture.ts";
import { runInCanonicalMatchRoom as runInDurableObject } from "./canonicalMatchTestFixture.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import { socketTestSessionHeaders } from "../test/socketTestSession.ts";
import { env as nativeEnv } from "cloudflare:workers";

import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  MATCH_SYNC_REFRESH_MS,
  MATCH_SYNC_LEGACY_SOCKET_PROTOCOL,
  MATCH_SYNC_SOCKET_PROTOCOL,
  applyMatchSyncDelta,
  materializeMatch,
  isMatchSyncUpdate,
  type MatchSyncSnapshot,
} from "@mons/shared/match-sync";
import { INVITE_METADATA_SOCKET_PROTOCOL } from "@mons/shared/invite-metadata";
import { INVITE_WAGERS_SOCKET_PROTOCOL } from "@mons/shared/invite-wagers";
import {
  REACTION_HEARTBEAT_REQUEST,
  REACTION_HEARTBEAT_RESPONSE,
} from "@mons/shared/reactions";
import type { InviteReactions } from "../src/inviteReactions.ts";
import type { InviteAlarmCoordinator } from "../src/inviteAlarmCoordinator.ts";
import type { InviteChannelsRoom } from "../src/inviteChannelsRoom.ts";
import type {
  MatchStateSyncReadRequest,
  MatchStateSyncReadResult,
  MatchStateRecord,
} from "../src/matchStateTypes.ts";
import {
  MATCH_SYNC_REPAIR_MS,
  MAX_CACHED_MATCH_SYNC_STATES,
  type MatchSyncRoom,
} from "../src/matchSyncRoom.ts";
import { GameSessionTransitionFailure } from "../src/gameSessionCodec.ts";
import { SnapshotRetryExhausted } from "../src/snapshotAdmission.ts";
const env = canonicalMatchEnvironment(nativeEnv);

type Room = DurableObjectStub<InviteReactions>;
type RefreshComponents = {
  matchSync: MatchSyncRoom;
  alarmCoordinator: InviteAlarmCoordinator;
  inviteChannels: InviteChannelsRoom;
};
type SyncReader = (
  input: MatchStateSyncReadRequest,
) => MatchStateSyncReadResult | Promise<MatchStateSyncReadResult>;
type Source = {
  invite: Record<string, unknown>;
  matches: Map<string, MatchStateRecord>;
  revisions: Map<string, number>;
  reads: string[];
  revisionReads: string[];
  metadataReads: number;
  wagerReads: number;
  epoch: number;
  read?: (
    playerId: string,
    matchId: string,
  ) => Promise<MatchStateRecord | null>;
};

const rooms: Room[] = [];
const sockets: WebSocket[] = [];
const match = matchDocumentFixture({
  version: 2,
  color: "white",
  emojiId: 1,
  aura: "none" as const,
  gameVariant: "standard",
  fen: "initial",
  status: "",
  flatMovesString: "",
  timer: "",
});

function setMatch(source: Source, key: string, value: Record<string, unknown>) {
  source.matches.set(key, matchDocumentFixture(value));
  const matchId = key.slice(key.indexOf("/") + 1);
  source.revisions.set(matchId, (source.revisions.get(matchId) ?? 0) + 1);
}

function trackSnapshotSerialization(matchId: string) {
  const stringify = vi.spyOn(JSON, "stringify");
  return () =>
    stringify.mock.calls.filter(
      ([value]) => value?.matchId === matchId && "hostMatch" in value,
    ).length;
}

async function install(room: Room, source: Source) {
  await runInDurableObject(room, (instance) => {
    const mutable = instance as unknown as {
      inviteReader: () => Promise<unknown>;
      wagerReader: () => Promise<never>;
      matchSync: {
        readSyncState: SyncReader;
        dependencies: { sourceEpoch: () => number };
      };
    };
    mutable.inviteReader = async () => {
      source.metadataReads++;
      return inviteDocumentFixture(structuredClone(source.invite));
    };
    mutable.wagerReader = async () => {
      source.wagerReads++;
      throw new Error("unexpected-wager-read");
    };
    mutable.matchSync.dependencies.sourceEpoch = () => source.epoch;
    const readMatch = async (playerId: string, matchId: string) => {
      source.reads.push(`${playerId}/${matchId}`);
      return source.read
        ? source.read(playerId, matchId)
        : structuredClone(source.matches.get(`${playerId}/${matchId}`) ?? null);
    };
    mutable.matchSync.readSyncState = async (input) => {
      const { matchId, playerId, opponentId } = input;
      source.revisionReads.push(matchId);
      const epoch = source.epoch;
      const revision = source.revisions.get(matchId) ?? 0;
      if (input.knownRevision === revision)
        return { status: "unchanged", epoch, revision };
      const [playerMatch, opponentMatch] = await Promise.all([
        readMatch(playerId, matchId),
        opponentId === null ? null : readMatch(opponentId, matchId),
      ]);
      return {
        status: "changed",
        epoch,
        revision,
        playerMatch,
        opponentMatch,
      };
    };
  });
}

async function fixture(paired = true) {
  const inviteId = `sync-${crypto.randomUUID()}`;
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  const source: Source = {
    invite: {
      hostId: "host-login",
      hostColor: "white",
      ...(paired ? { guestId: "guest-login" } : {}),
    },
    matches: new Map([
      [
        `host-login/${inviteId}`,
        matchDocumentFixture({ ...match, sessionCreation: "private" }),
      ],
      ...(paired
        ? [
            [
              `guest-login/${inviteId}`,
              matchDocumentFixture({ ...match, color: "black" }),
            ] as [string, MatchStateRecord],
          ]
        : []),
    ]),
    revisions: new Map(),
    reads: [],
    revisionReads: [],
    metadataReads: 0,
    wagerReads: 0,
    epoch: 1,
  };
  rooms.push(room);
  await install(room, source);
  return { inviteId, room, source };
}

function addRematches(source: Source, inviteId: string, count: number) {
  const ids = Array.from({ length: count }, (_, index) => index + 1);
  source.invite.hostRematches = ids.join(";");
  for (const index of ids) {
    setMatch(source, `host-login/${inviteId}${index}`, match);
  }
}

function accept(response: Response) {
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const messages: string[] = [];
  const readers: ((value: string) => void)[] = [];
  socket.addEventListener("message", (event) => {
    const reader = readers.shift();
    if (reader) reader(String(event.data));
    else messages.push(String(event.data));
  });
  socket.accept();
  sockets.push(socket);
  const read = () =>
    messages.length
      ? Promise.resolve(messages.shift()!)
      : new Promise<string>((resolve) => readers.push(resolve));
  let latest: MatchSyncSnapshot | null = null;
  return {
    socket,
    messages,
    read,
    snapshot: async () => {
      const value: unknown = JSON.parse(await read());
      if (!isMatchSyncUpdate(value)) throw new Error("invalid-match-update");
      if (value.type === "snapshot") latest = materializeMatch(value.snapshot);
      else if (value.type === "delta" && latest)
        latest = applyMatchSyncDelta(latest, value);
      else throw new Error("unexpected-match-update");
      if (!latest) throw new Error("invalid-match-delta");
      return latest;
    },
  };
}

async function connect(
  room: Pick<InviteReactions, "readMatches" | "fetch">,
  inviteId: string,
  matchId = inviteId,
  overrides: Record<string, string> = {},
) {
  const value = await room.readMatches(inviteId, matchId);
  if (value.status !== "ok") throw new Error("fixture-match-missing");
  return accept(
    await room.fetch(
      new Request("https://room.internal/matches/socket", {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": MATCH_SYNC_SOCKET_PROTOCOL,
          "X-Mons-Match-Invite": inviteId,
          "X-Mons-Match-Match": matchId,
          "X-Mons-Match-Role": "host",
          "X-Mons-Match-Actor": "host-login",
          "X-Mons-Match-IP": "192.0.2.1",
          "X-Mons-Match-Revision": String(value.snapshot.revision),
          "X-Mons-Match-Protected": "0",
          "X-Mons-Match-Authenticated": "1",
          ...socketTestSessionHeaders(),
          ...overrides,
        },
      }),
    ),
  );
}

async function runNextAlarm(room: Room) {
  const next = await runInDurableObject(room, (_instance, state) =>
    state.storage.getAlarm(),
  );
  if (next !== null && next > Date.now())
    vi.spyOn(Date, "now").mockReturnValue(next);
  return runDurableObjectAlarm(room);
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

describe("live match snapshots", () => {
  it("reads each subscriber attachment once to deliver a changed match", async () => {
    const { room, inviteId, source } = await fixture();
    const client = await connect(room, inviteId);
    await client.snapshot();
    setMatch(source, `host-login/${inviteId}`, { ...match, fen: "updated" });
    await room.notifyMatchesChanged(inviteId, [inviteId]);
    await runInDurableObject(room, async (instance, state) => {
      const socket = state.getWebSockets("channel:matches")[0]!;
      const reads = vi.spyOn(socket, "deserializeAttachment");
      const send = vi.spyOn(socket, "send");
      await instance.readMatches(inviteId, inviteId);
      expect(send).toHaveBeenCalledOnce();
      const sentAt = send.mock.invocationCallOrder[0]!;
      expect(
        reads.mock.invocationCallOrder.filter((at) => at < sentAt),
      ).toHaveLength(1);
    });
    expect((await client.snapshot()).revision).toBe(2);
  });

  it.each([false, true])(
    "keeps single-match notification reads bounded with duplicate targets %s",
    async (duplicate) => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { room, inviteId, source } = await fixture(false);
      addRematches(source, inviteId, 2);
      const matchIds = [inviteId, `${inviteId}1`, `${inviteId}2`];
      for (const matchId of matchIds) {
        const channel = await connect(room, inviteId, matchId);
        await channel.snapshot();
      }
      await runInDurableObject(room, async (instance, state) => {
        const attachments = state
          .getWebSockets("channel:matches")
          .map((socket) => vi.spyOn(socket, "deserializeAttachment"));
        const enumerate = vi.spyOn(state, "getWebSockets");
        try {
          await instance.notifyMatchesChanged(
            inviteId,
            duplicate ? [inviteId, inviteId] : [inviteId],
          );
          expect(
            enumerate.mock.calls.filter(([tag]) => tag === "channel:matches"),
          ).toHaveLength(1);
          for (const spy of attachments) expect(spy).toHaveBeenCalledOnce();
          expect(
            state.storage.sql
              .exec<{ match_id: string; next_at_ms: number }>(
                "SELECT match_id, next_at_ms FROM match_sync_snapshots_canonical ORDER BY match_id",
              )
              .toArray(),
          ).toEqual(
            matchIds.map((matchId) => ({
              match_id: matchId,
              next_at_ms:
                matchId === inviteId ? now : now + MATCH_SYNC_REPAIR_MS,
            })),
          );
        } finally {
          enumerate.mockRestore();
          for (const spy of attachments) spy.mockRestore();
        }
      });
    },
  );

  it.each(["all", "explicit"] as const)(
    "groups subscribers once when notifying %s match targets",
    async (targets) => {
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { room, inviteId, source } = await fixture(false);
      addRematches(source, inviteId, 3);
      const subscribedIds = [inviteId, `${inviteId}1`, `${inviteId}2`];
      for (const matchId of subscribedIds) {
        const channel = await connect(room, inviteId, matchId);
        await channel.snapshot();
      }
      const idleMatchId = `${inviteId}3`;
      await room.readMatches(inviteId, idleMatchId);
      await runInDurableObject(room, async (instance, state) => {
        const enumerate = vi.spyOn(state, "getWebSockets");
        try {
          await instance.notifyMatchesChanged(
            inviteId,
            targets === "explicit"
              ? [...subscribedIds, subscribedIds[0]!, idleMatchId]
              : undefined,
          );
          expect(
            enumerate.mock.calls.filter(([tag]) => tag === "channel:matches"),
          ).toHaveLength(1);
          const scheduled = state.storage.sql
            .exec<{ match_id: string; next_at_ms: number | null }>(
              "SELECT match_id, next_at_ms FROM match_sync_snapshots_canonical ORDER BY match_id",
            )
            .toArray();
          expect(scheduled).toEqual([
            ...subscribedIds.map((matchId) => ({
              match_id: matchId,
              next_at_ms: now,
            })),
            { match_id: idleMatchId, next_at_ms: null },
          ]);
          enumerate.mockClear();
          await instance.notifyMatchesChanged(inviteId, []);
          expect(enumerate).not.toHaveBeenCalled();
        } finally {
          enumerate.mockRestore();
        }
      });
    },
  );

  it("keeps an unchanged refresh read-only once an unsubscribed match has no deadline", async () => {
    const { room, inviteId, source } = await fixture();
    const initial = await room.readMatches(inviteId, inviteId);
    expect(initial.status).toBe("ok");
    await runInDurableObject(room, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE match_sync_snapshots_canonical SET next_at_ms = 0 WHERE match_id = ?",
        inviteId,
      );
      const refresh = () =>
        instance.readMatches(inviteId, inviteId, { fresh: true });
      expect(await refresh()).toEqual(initial);
      expect(
        state.storage.sql
          .exec(
            "SELECT next_at_ms FROM match_sync_snapshots_canonical WHERE match_id = ?",
            inviteId,
          )
          .one().next_at_ms,
      ).toBeNull();
      const reads = source.revisionReads.length;
      const exec = vi.spyOn(state.storage.sql, "exec");
      try {
        expect(await refresh()).toEqual(initial);
        expect(source.revisionReads).toHaveLength(reads + 1);
        expect(exec.mock.calls).toContainEqual([
          expect.stringMatching(
            /^SELECT .* FROM match_sync_snapshots_canonical/,
          ),
          inviteId,
        ]);
        expect(
          exec.mock.calls.filter(([sql]) => !sql.startsWith("SELECT")),
        ).toEqual([]);
      } finally {
        exec.mockRestore();
      }
    });
  });

  it("preserves a recent match snapshot after a wager-only notification", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const { room, inviteId, source } = await fixture();
    const initial = await room.readMatches(inviteId, inviteId);
    const metadataReads = source.metadataReads;
    const revisionReads = source.revisionReads.length;
    const recordReads = source.reads.length;
    await room.notifyWagersChanged(inviteId);
    expect(await room.readMatches(inviteId, inviteId)).toEqual(initial);
    expect(source.metadataReads).toBe(metadataReads);
    expect(source.revisionReads).toHaveLength(revisionReads);
    expect(source.reads).toHaveLength(recordReads);
    expect(source.wagerReads).toBe(0);
    expect(
      await runInDurableObject(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBeNull();
  });

  it.each(["metadata", "pair"] as const)(
    "keeps an in-flight match %s read through a wager-only notification",
    async (stage) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const { room, inviteId, source } = await fixture();
      await runInDurableObject(room, async (instance) => {
        const target = instance as unknown as {
          inviteReader: (id: string) => Promise<unknown>;
          matchSync: { readSyncState: SyncReader };
        };
        let started!: () => void;
        let release!: () => void;
        const began = new Promise<void>((resolve) => {
          started = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let paused = false;
        const hold = async <T>(value: T): Promise<T> => {
          if (!paused) {
            paused = true;
            started();
            await gate;
          }
          return value;
        };
        if (stage === "metadata") {
          const read = target.inviteReader;
          target.inviteReader = async (id) => hold(await read(id));
        } else {
          const read = target.matchSync.readSyncState;
          target.matchSync.readSyncState = async (input) =>
            hold(await read(input));
        }
        const first = instance.readMatches(inviteId, inviteId);
        try {
          await began;
          await instance.notifyWagersChanged(inviteId);
          const second = instance.readMatches(inviteId, inviteId);
          release();
          const results = await Promise.all([first, second]);
          expect(results[0]!).toEqual(results[1]!);
          expect(results[0]!).toMatchObject({
            status: "ok",
            snapshot: { revision: 1, hostMatch: { fen: "initial" } },
          });
        } finally {
          release();
          await first;
        }
      });
      expect(source.metadataReads).toBe(1);
      expect(source.revisionReads).toEqual([inviteId]);
      expect(source.reads).toEqual([
        `host-login/${inviteId}`,
        `guest-login/${inviteId}`,
      ]);
      expect(source.wagerReads).toBe(0);
    },
  );

  it("bounds idle snapshots, keeps recent reads cached and restores evicted revisions", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const { room, inviteId, source } = await fixture();
    addRematches(source, inviteId, MAX_CACHED_MATCH_SYNC_STATES + 1);
    await room.readMatches(inviteId, inviteId);
    setMatch(source, `host-login/${inviteId}`, { ...match, fen: "updated" });
    await room.notifyMatchesChanged(inviteId, [inviteId]);
    const changed = await room.readMatches(inviteId, inviteId);
    expect(changed).toMatchObject({ snapshot: { revision: 2 } });
    for (let index = 1; index < MAX_CACHED_MATCH_SYNC_STATES; index++) {
      await room.readMatches(inviteId, `${inviteId}${index}`);
    }
    await room.readMatches(inviteId, `${inviteId}1`);
    await room.readMatches(
      inviteId,
      `${inviteId}${MAX_CACHED_MATCH_SYNC_STATES}`,
    );
    await room.readMatches(
      inviteId,
      `${inviteId}${MAX_CACHED_MATCH_SYNC_STATES + 1}`,
    );
    const reads = source.reads.length;
    await room.readMatches(inviteId, `${inviteId}1`);
    expect(source.reads).toHaveLength(reads);
    expect(await room.readMatches(inviteId, inviteId)).toEqual(changed);
    expect(source.reads).toHaveLength(reads + 2);
    const retained = await runInDurableObject(room, (instance, state) => ({
      cached: (
        instance as unknown as { matchSync: { states: Map<string, unknown> } }
      ).matchSync.states.size,
      persisted: state.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM match_sync_snapshots_canonical",
        )
        .one().count,
    }));
    expect(retained).toEqual({
      cached: MAX_CACHED_MATCH_SYNC_STATES,
      persisted: MAX_CACHED_MATCH_SYNC_STATES + 2,
    });
  });

  it("preserves pending read coalescing and invalidation under cache pressure", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const { room, inviteId, source } = await fixture();
    addRematches(source, inviteId, MAX_CACHED_MATCH_SYNC_STATES + 1);
    await runInDurableObject(room, async (instance) => {
      let started!: () => void;
      let release!: () => void;
      const began = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let paused = false;
      source.read = async (playerId, matchId) => {
        const value = structuredClone(
          source.matches.get(`${playerId}/${matchId}`) ?? null,
        );
        if (!paused && playerId === "host-login" && matchId === inviteId) {
          paused = true;
          started();
          await gate;
        }
        return value;
      };
      const first = instance.readMatches(inviteId, inviteId);
      await began;
      try {
        for (
          let index = 1;
          index <= MAX_CACHED_MATCH_SYNC_STATES + 1;
          index++
        ) {
          await instance.readMatches(inviteId, `${inviteId}${index}`);
        }
        setMatch(source, `host-login/${inviteId}`, { ...match, fen: "newest" });
        await instance.notifyMatchesChanged(inviteId);
        const second = instance.readMatches(inviteId, inviteId);
        release();
        const results = await Promise.all([first, second]);
        expect(results[0]!).toEqual(results[1]!);
        expect(results[0]!).toMatchObject({
          status: "ok",
          snapshot: { revision: 1, hostMatch: { fen: "newest" } },
        });
        expect(
          source.reads.filter((key) => key === `host-login/${inviteId}`),
        ).toHaveLength(2);
      } finally {
        release();
        await first;
      }
    });
  });

  it("retains subscribed matches during cache pressure and delivers later changes", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const { room, inviteId, source } = await fixture();
    addRematches(source, inviteId, MAX_CACHED_MATCH_SYNC_STATES + 1);
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    for (let index = 1; index <= MAX_CACHED_MATCH_SYNC_STATES + 1; index++) {
      await room.readMatches(inviteId, `${inviteId}${index}`);
    }
    const reads = source.reads.length;
    await room.readMatches(inviteId, inviteId);
    expect(source.reads).toHaveLength(reads);
    setMatch(source, `host-login/${inviteId}`, { ...match, fen: "notified" });
    await room.notifyMatchesChanged(inviteId, [inviteId]);
    await runNextAlarm(room);
    expect(await channel.snapshot()).toMatchObject({
      revision: 2,
      hostMatch: { fen: "notified" },
    });
  });

  it.each(["forced", "notification", "alarm"] as const)(
    "checks canonical revisions without reading unchanged records during a %s refresh",
    async (refresh) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      const initial = await channel.snapshot();
      const serializations = trackSnapshotSerialization(inviteId);
      const reads = source.reads.length;
      const revisionReads = source.revisionReads.length;
      if (refresh === "forced") {
        expect(
          await room.readMatches(inviteId, inviteId, { fresh: true }),
        ).toMatchObject({ snapshot: initial });
      } else {
        if (refresh === "notification")
          await room.notifyMatchesChanged(inviteId, [inviteId]);
        await runNextAlarm(room);
      }
      expect(source.reads).toHaveLength(reads);
      expect(source.revisionReads).toHaveLength(revisionReads + 1);
      expect(serializations()).toBe(0);
      expect(channel.messages).toHaveLength(0);
      expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
        snapshot: initial,
      });
      expect(
        await runInDurableObject(room, (_instance, state) =>
          state.storage.getAlarm(),
        ),
      ).not.toBeNull();
    },
  );

  it.each(["match", "metadata", "epoch"] as const)(
    "rebuilds after a %s version change while preserving an unchanged public revision",
    async (changed) => {
      const { room, inviteId, source } = await fixture();
      const initial = await room.readMatches(inviteId, inviteId);
      const initialReads = source.reads.length;
      const serializations = trackSnapshotSerialization(inviteId);
      if (changed === "match") {
        setMatch(source, `host-login/${inviteId}`, {
          ...match,
          sessionCreation: "private-changed",
        });
      } else if (changed === "metadata") {
        source.invite.hostRematches = "1";
      } else {
        source.epoch++;
      }
      const refreshed = await room.readMatches(inviteId, inviteId, {
        fresh: true,
      });
      expect(source.reads).toHaveLength(initialReads + 2);
      expect(refreshed.status).toBe("ok");
      if (refreshed.status !== "ok" || initial.status !== "ok")
        throw new Error("fixture-match-missing");
      expect(refreshed.snapshot).toEqual(initial.snapshot);
      expect(serializations()).toBeGreaterThan(0);
      const rebuilt = serializations();
      const reads = source.reads.length;
      await room.readMatches(inviteId, inviteId, { fresh: true });
      expect(source.reads).toHaveLength(reads);
      expect(serializations()).toBe(rebuilt);
    },
  );

  it("loads canonical records after eviction before reusing an unchanged projection", async () => {
    const { room, inviteId, source } = await fixture();
    const initial = await room.readMatches(inviteId, inviteId);
    const reads = source.reads.length;
    await evictDurableObject(room);
    await install(room, source);
    expect(await room.readMatches(inviteId, inviteId)).toEqual(initial);
    expect(source.reads).toHaveLength(reads + 2);
    expect(await room.readMatches(inviteId, inviteId, { fresh: true })).toEqual(
      initial,
    );
    expect(source.reads).toHaveLength(reads + 2);
  });

  it.each(["host", "guest"] as const)(
    "does not reuse a projection for a changed %s with the same metadata revision",
    async (role) => {
      const { room, inviteId, source } = await fixture();
      await room.readMatches(inviteId, inviteId);
      const reads = source.reads.length;
      source.matches.set(
        `replacement-login/${inviteId}`,
        matchDocumentFixture({
          ...match,
          color: role === "host" ? "white" : "black",
          fen: "replacement",
        }),
      );
      await runInDurableObject(room, async (instance) => {
        const metadata = await instance.readMetadata(inviteId);
        if (metadata.status !== "ok")
          throw new Error("fixture-metadata-missing");
        const target = instance as unknown as {
          matchSync: {
            dependencies: { readMetadata: () => Promise<typeof metadata> };
          };
        };
        target.matchSync.dependencies.readMetadata = async () => ({
          ...metadata,
          snapshot: {
            ...metadata.snapshot,
            [`${role}Id`]: "replacement-login",
          },
        });
        await instance.notifyMatchesChanged(inviteId, [inviteId]);
        expect(await instance.readMatches(inviteId, inviteId)).toMatchObject({
          snapshot: {
            [`${role}PlayerId`]: "replacement-login",
            [`${role}Match`]: { fen: "replacement" },
          },
        });
      });
      expect(source.reads).toHaveLength(reads + 2);
    },
  );

  it.each(["cold", "revision", "epoch", "invalid-revision"] as const)(
    "rejects an unchanged response with an invalid %s cache proof",
    async (failure) => {
      const { room, inviteId } = await fixture();
      if (failure !== "cold") await room.readMatches(inviteId, inviteId);
      await runInDurableObject(room, async (instance) => {
        const target = instance as unknown as {
          matchSync: { readSyncState: SyncReader };
        };
        target.matchSync.readSyncState = (input) => ({
          status: "unchanged",
          epoch: input.epoch + (failure === "epoch" ? 1 : 0),
          revision:
            failure === "invalid-revision"
              ? NaN
              : (input.knownRevision ?? 0) + (failure === "revision" ? 1 : 0),
        });
        await instance.notifyMatchesChanged(inviteId, [inviteId]);
        await expect(instance.readMatches(inviteId, inviteId)).rejects.toThrow(
          "match-sync-source-invalid",
        );
      });
    },
  );

  it.each(["success", "failure"] as const)(
    "discards an in-flight unchanged %s after a match notification",
    async (completion) => {
      const { room, inviteId, source } = await fixture();
      const initial = await room.readMatches(inviteId, inviteId);
      const reads = source.reads.length;
      await runInDurableObject(room, async (instance) => {
        const target = instance as unknown as {
          matchSync: { readSyncState: SyncReader };
        };
        const readSyncState = target.matchSync.readSyncState;
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let paused = false;
        target.matchSync.readSyncState = async (input) => {
          const result = await readSyncState(input);
          if (!paused) {
            paused = true;
            expect(result.status).toBe("unchanged");
            started.resolve();
            await release.promise;
            if (completion === "failure") throw new Error("stale-source");
          }
          return result;
        };
        await instance.notifyMatchesChanged(inviteId, [inviteId]);
        const first = instance.readMatches(inviteId, inviteId);
        await started.promise;
        try {
          setMatch(source, `host-login/${inviteId}`, {
            ...match,
            fen: "newest",
          });
          await instance.notifyMatchesChanged(inviteId, [inviteId]);
          const second = instance.readMatches(inviteId, inviteId);
          release.resolve();
          const results = await Promise.all([first, second]);
          expect(results[0]!).toEqual(results[1]!);
          expect(results[0]!).not.toEqual(initial);
          expect(results[0]!).toMatchObject({
            snapshot: { revision: 2, hostMatch: { fen: "newest" } },
          });
        } finally {
          release.resolve();
          await first;
        }
      });
      expect(source.reads).toHaveLength(reads + 2);
    },
  );

  it("publishes the next move immediately after the previous snapshot was sent", async () => {
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    const initial = await channel.snapshot();
    await runInDurableObject(room, async (instance, state) => {
      const { matchSync } = instance as unknown as { matchSync: MatchSyncRoom };
      const socket = state.getWebSockets("channel:matches")[0]!;
      const send = socket.send.bind(socket);
      const sent = Promise.withResolvers<void>();
      const spy = vi.spyOn(socket, "send").mockImplementationOnce((message) => {
        send(message);
        sent.resolve();
      });
      const deadline = matchSync.nextAlarm();
      setMatch(source, `host-login/${inviteId}`, { ...match, fen: "first" });
      const first = matchSync.publishMove(inviteId, inviteId);
      await sent.promise;
      setMatch(source, `host-login/${inviteId}`, { ...match, fen: "second" });
      const second = matchSync.publishMove(inviteId, inviteId);
      await Promise.all([first, second]);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(matchSync.nextAlarm()).toBe(deadline);
    });
    expect(await channel.snapshot()).toMatchObject({
      revision: initial.revision + 1,
      hostMatch: { fen: "first" },
    });
    expect(await channel.snapshot()).toMatchObject({
      revision: initial.revision + 2,
      hostMatch: { fen: "second" },
    });
  });

  it("allows a fresh read after a refresh fails before its first await", async () => {
    const { room, inviteId } = await fixture();
    await runInDurableObject(room, async (instance) => {
      const { matchSync } = instance as unknown as {
        matchSync: {
          dependencies: { sourceEpoch: () => number };
          read: MatchSyncRoom["read"];
        };
      };
      vi.spyOn(matchSync.dependencies, "sourceEpoch").mockImplementationOnce(
        () => {
          throw new Error("source-unavailable");
        },
      );
      await expect(matchSync.read(inviteId, inviteId)).rejects.toThrow(
        "source-unavailable",
      );
      expect(await matchSync.read(inviteId, inviteId)).toMatchObject({
        status: "ok",
        snapshot: { revision: 1 },
      });
    });
  });

  it("coalesces overlapping move refreshes and only broadcasts the latest target", async () => {
    const { room, inviteId, source } = await fixture();
    addRematches(source, inviteId, 1);
    const target = await connect(room, inviteId);
    const other = await connect(room, inviteId, `${inviteId}1`);
    await Promise.all([target.snapshot(), other.snapshot()]);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    source.read = async (playerId, matchId) => {
      const value = source.matches.get(`${playerId}/${matchId}`) ?? null;
      if (playerId === "host-login" && value?.fen === "first") {
        started.resolve();
        await resume.promise;
      }
      return value;
    };
    const before = source.revisionReads.length;
    await runInDurableObject(room, async (instance) => {
      const { matchSync } = instance as unknown as { matchSync: MatchSyncRoom };
      setMatch(source, `host-login/${inviteId}`, { ...match, fen: "first" });
      const first = matchSync.publishMove(inviteId, inviteId);
      await started.promise;
      setMatch(source, `host-login/${inviteId}`, { ...match, fen: "latest" });
      const second = matchSync.publishMove(inviteId, inviteId);
      resume.resolve();
      await Promise.all([first, second]);
    });
    expect(source.revisionReads.slice(before)).toEqual([inviteId, inviteId]);
    expect(await target.snapshot()).toMatchObject({
      revision: 2,
      hostMatch: { fen: "latest" },
    });
    expect(target.messages).toHaveLength(0);
    expect(other.messages).toHaveLength(0);
  });

  it.each(["read", "alarm"] as const)(
    "preserves retries and advances the repair deadline when a %s joins a move refresh",
    async (joiner) => {
      const now = Date.now() + 60_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      await channel.snapshot();
      setMatch(source, `host-login/${inviteId}`, { ...match, fen: "latest" });
      await runInDurableObject(room, async (instance) => {
        const { matchSync } = instance as unknown as {
          matchSync: MatchSyncRoom;
        };
        const started = Promise.withResolvers<void>();
        const blocked = Promise.withResolvers<void>();
        let attempts = 0;
        source.read = async (playerId, matchId) => {
          if (playerId === "host-login" && ++attempts === 1) {
            started.resolve();
            await blocked.promise;
            throw new Error("transient");
          }
          return source.matches.get(`${playerId}/${matchId}`) ?? null;
        };
        const push = matchSync.publishMove(inviteId, inviteId);
        await started.promise;
        clock.mockReturnValue(now + MATCH_SYNC_REPAIR_MS);
        const joined =
          joiner === "alarm"
            ? matchSync.alarm()
            : matchSync.read(inviteId, inviteId);
        await Promise.resolve();
        blocked.resolve();
        await Promise.all([push, joined]);
        expect(attempts).toBe(2);
        expect(matchSync.nextAlarm()).toBe(Date.now() + MATCH_SYNC_REPAIR_MS);
      });
      expect(await channel.snapshot()).toMatchObject({
        revision: 2,
        hostMatch: { fen: "latest" },
      });
      expect(channel.socket.readyState).toBe(WebSocket.OPEN);
    },
  );

  it.each([false, true])(
    "keeps the repair interval when a move meets a pending transition (shared: %s)",
    async (shared) => {
      const now = Date.now() + 60_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      await channel.snapshot();
      setMatch(source, `host-login/${inviteId}`, { ...match, fen: "latest" });
      const pending = new GameSessionTransitionFailure("resource-pending");
      source.read = async () => {
        throw pending;
      };
      await runInDurableObject(room, async (instance, state) => {
        const { matchSync } = instance as unknown as {
          matchSync: MatchSyncRoom;
        };
        const push = matchSync.publishMove(inviteId, inviteId);
        const read = shared ? matchSync.read(inviteId, inviteId) : undefined;
        await Promise.all([
          expect(push).rejects.toBe(pending),
          read && expect(read).rejects.toBe(pending),
        ]);
        expect(matchSync.nextAlarm()).toBe(now + MATCH_SYNC_REPAIR_MS);
        expect(await state.storage.getAlarm()).toBe(now + MATCH_SYNC_REPAIR_MS);
      });
      delete source.read;
      await runNextAlarm(room);
      expect(await channel.snapshot()).toMatchObject({
        hostMatch: { fen: "latest" },
      });
    },
  );

  it("keeps the earlier repair after a joining socket exhausts its transition retries", async () => {
    const now = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { room, inviteId, source } = await fixture();
    const client = await connect(room, inviteId);
    await client.snapshot();
    clock.mockReturnValue(now + MATCH_SYNC_REPAIR_MS - 1_000);
    setMatch(source, `host-login/${inviteId}`, { ...match, fen: "committed" });
    const pending = new GameSessionTransitionFailure("resource-pending");
    source.read = async () => {
      throw pending;
    };
    await runInDurableObject(room, async (instance) => {
      const { matchSync } = instance as unknown as RefreshComponents;
      const admission = matchSync.beginGameAdmission(inviteId, inviteId);
      const reads = source.revisionReads.length;
      try {
        const push = matchSync.publishMove(inviteId, inviteId);
        await Promise.all([
          expect(push).rejects.toBe(pending),
          expect(admission.refresh(1)).rejects.toBe(pending),
        ]);
        expect(source.revisionReads.length - reads).toBe(3);
        expect(matchSync.nextAlarm()).toBe(now + MATCH_SYNC_REPAIR_MS);
      } finally {
        admission.release();
      }
    });
    delete source.read;
    await runNextAlarm(room);
    expect(await client.snapshot()).toMatchObject({
      hostMatch: { fen: "committed" },
    });
  });

  it("retains normal retries when a read joins just after the move lookup rejects", async () => {
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    setMatch(source, `host-login/${inviteId}`, { ...match, fen: "latest" });
    await runInDurableObject(room, async (instance) => {
      const { matchSync } = instance as unknown as RefreshComponents;
      const lookup = matchSync as unknown as { readSyncState: SyncReader };
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<MatchStateSyncReadResult>();
      const readPair = vi
        .spyOn(lookup, "readSyncState")
        .mockImplementationOnce(() => {
          started.resolve();
          return pending.promise;
        });
      const push = matchSync.publishMove(inviteId, inviteId);
      await started.promise;
      pending.reject(new Error("transient"));
      await Promise.resolve();
      const read = matchSync.read(inviteId, inviteId, true);
      const [, result] = await Promise.all([push, read]);
      expect(readPair).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({
        snapshot: { hostMatch: { fen: "latest" } },
      });
    });
    expect(await channel.snapshot()).toMatchObject({
      hostMatch: { fen: "latest" },
    });
    expect(channel.messages).toHaveLength(0);
  });

  it.each(["resolved", "rejected"] as const)(
    "delivers a newer move when scheduling a pending transition retry is %s",
    async (outcome) => {
      const now = Date.now() + 60_000;
      vi.spyOn(Date, "now").mockReturnValue(now);
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      const initial = await channel.snapshot();
      await runInDurableObject(room, async (instance, state) => {
        const { matchSync, alarmCoordinator, inviteChannels } =
          instance as unknown as RefreshComponents;
        const scheduling = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const metadata = vi.spyOn(inviteChannels, "readMetadata");
        for (let i = 0; i < 3; i++)
          metadata.mockRejectedValueOnce(
            new GameSessionTransitionFailure("resource-pending"),
          );
        const schedule = vi
          .spyOn(alarmCoordinator, "schedule")
          .mockImplementationOnce(async () => {
            scheduling.resolve();
            await resume.promise;
            if (outcome === "rejected") throw new Error("old-retry-failed");
          });
        const read = matchSync.read(inviteId, inviteId, true);
        await scheduling.promise;
        setMatch(source, `host-login/${inviteId}`, {
          ...match,
          fen: "committed",
        });
        const move = matchSync.publishMove(inviteId, inviteId);
        resume.resolve();
        const [result] = await Promise.all([read, move]);
        expect(result).toMatchObject({
          status: "ok",
          snapshot: {
            revision: initial.revision + 1,
            hostMatch: { fen: "committed" },
          },
        });
        expect(metadata).toHaveBeenCalledTimes(4);
        expect(
          schedule.mock.calls.every(
            ([atMs]) => atMs === now + MATCH_SYNC_REPAIR_MS,
          ),
        ).toBe(true);
        expect(matchSync.nextAlarm()).toBe(now + MATCH_SYNC_REPAIR_MS);
        expect(await state.storage.getAlarm()).toBe(now + MATCH_SYNC_REPAIR_MS);
      });
      expect(await channel.snapshot()).toMatchObject({
        revision: initial.revision + 1,
        hostMatch: { fen: "committed" },
      });
      expect(channel.messages).toHaveLength(0);
    },
  );

  it.each(["resolved", "rejected"])(
    "bounds retries and recovers after invalidated repair scheduling is %s",
    async (outcome) => {
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      const initial = await channel.snapshot();
      await runInDurableObject(room, async (instance) => {
        const { matchSync, alarmCoordinator, inviteChannels } =
          instance as unknown as RefreshComponents;
        const metadata = vi
          .spyOn(inviteChannels, "readMetadata")
          .mockRejectedValue(
            new GameSessionTransitionFailure("resource-pending"),
          );
        const failure = new Error("alarm-unavailable");
        const schedule = vi
          .spyOn(alarmCoordinator, "schedule")
          .mockImplementation(async () => {
            matchSync.invalidateSource();
            if (outcome === "rejected") throw failure;
          });
        try {
          const result = matchSync.read(inviteId, inviteId, true);
          if (outcome === "rejected")
            await expect(result).rejects.toBe(failure);
          else
            await expect(result).rejects.toThrow(
              "match-sync-source-kept-changing",
            );
          expect(schedule).toHaveBeenCalledTimes(3);
          expect(metadata).toHaveBeenCalledTimes(9);
        } finally {
          schedule.mockRestore();
          metadata.mockRestore();
        }
        setMatch(source, `host-login/${inviteId}`, { ...match, fen: "latest" });
        await matchSync.publishMove(inviteId, inviteId);
      });
      expect(await channel.snapshot()).toMatchObject({
        revision: initial.revision + 1,
        hostMatch: { fen: "latest" },
      });
    },
  );

  it.each(["invite", "match", "actor", "epoch", "invalidation"] as const)(
    "reloads the canonical pair when the committed move has a mismatched %s",
    async (mismatch) => {
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      await channel.snapshot();
      const reads = source.reads.length;
      setMatch(source, `host-login/${inviteId}`, {
        ...match,
        fen: "canonical",
        flatMovesString: "a",
      });
      await runInDurableObject(room, async (instance) => {
        const { matchSync, inviteChannels } =
          instance as unknown as RefreshComponents;
        if (mismatch === "invalidation") inviteChannels.invalidate();
        await matchSync.publishMove(inviteId, inviteId, {
          inviteId: mismatch === "invite" ? "other" : inviteId,
          matchId: mismatch === "match" ? `${inviteId}1` : inviteId,
          playerId: mismatch === "actor" ? "other-login" : "host-login",
          epoch: mismatch === "epoch" ? 2 : source.epoch,
          append: "a",
          revision: 1,
          value: match,
        });
      });
      expect(source.reads).toHaveLength(reads + 2);
      expect(await channel.snapshot()).toMatchObject({
        hostMatch: { fen: "canonical", flatMovesString: "a" },
      });
    },
  );

  it("rechecks participant access before sending a committed move", async () => {
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const closed = new Promise<CloseEvent>((resolve) =>
      channel.socket.addEventListener("close", resolve, { once: true }),
    );
    await runInDurableObject(room, async (instance) => {
      const { matchSync } = instance as unknown as { matchSync: MatchSyncRoom };
      source.invite.hostId = "different-login";
      setMatch(source, `different-login/${inviteId}`, {
        ...match,
        fen: "new-position",
      });
      await instance.notifyMetadataChanged(inviteId);
      await matchSync.publishMove(inviteId, inviteId);
    });
    expect((await closed).code).toBe(1008);
    expect(channel.messages).toHaveLength(0);
  });

  it("revalidates password-only access changes without rebuilding the projection", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { room, inviteId, source } = await fixture(false);
    const channel = await connect(room, inviteId, inviteId, {
      "X-Mons-Match-Role": "spectator",
      "X-Mons-Match-Actor": "",
    });
    await channel.snapshot();
    const initial = await room.readMatches(inviteId, inviteId);
    if (initial.status !== "ok") throw new Error("fixture-match-missing");
    const serializations = trackSnapshotSerialization(inviteId);
    const closed = new Promise<CloseEvent>((resolve) =>
      channel.socket.addEventListener("close", resolve, { once: true }),
    );
    source.invite.password = "private";
    await room.notifyMetadataChanged(inviteId);
    await runNextAlarm(room);
    expect((await closed).code).toBe(1008);
    expect(channel.messages).toHaveLength(0);
    expect(serializations()).toBe(0);
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      snapshot: initial.snapshot,
      metadata: {
        passwordProtected: true,
        snapshot: { revision: initial.metadata.snapshot.revision },
      },
    });
  });

  it("publishes committed metadata and matches inline while wager work is blocked", async () => {
    const { room, inviteId, source } = await fixture(false);
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const metadata = await room.readMetadata(inviteId);
    if (metadata.status !== "ok") throw new Error("metadata-missing");
    const metadataChannel = accept(
      await room.fetch(
        new Request("https://room.internal/metadata/socket", {
          headers: {
            Upgrade: "websocket",
            "Sec-WebSocket-Protocol": INVITE_METADATA_SOCKET_PROTOCOL,
            "X-Mons-Metadata-Invite": inviteId,
            "X-Mons-Metadata-Role": "host",
            "X-Mons-Metadata-Actor": "host-login",
            "X-Mons-Metadata-IP": "192.0.2.1",
            "X-Mons-Metadata-Revision": String(metadata.snapshot.revision),
            "X-Mons-Metadata-Protected": "0",
            "X-Mons-Metadata-Authenticated": "1",
            ...socketTestSessionHeaders(),
          },
        }),
      ),
    );
    await metadataChannel.read();
    await runInDurableObject(room, async (instance) => {
      let began!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => (began = resolve));
      const blocked = new Promise<void>((resolve) => (release = resolve));
      const mutable = instance as unknown as {
        wagerReader: () => Promise<[]>;
      };
      mutable.wagerReader = async () => {
        began();
        await blocked;
        return [];
      };
      const wagers = instance.readWagers(inviteId);
      await entered;
      try {
        source.invite.guestId = "guest-login";
        setMatch(source, `guest-login/${inviteId}`, {
          ...match,
          color: "black",
        });
        const reads = source.metadataReads;
        await instance.notifySessionCommitted(inviteId);
        expect(source.metadataReads).toBe(reads + 1);
      } finally {
        release();
        await wagers;
      }
    });
    expect(JSON.parse(await metadataChannel.read()).snapshot).toMatchObject({
      guestId: "guest-login",
      revision: 2,
    });
    expect(await channel.snapshot()).toMatchObject({
      guestPlayerId: "guest-login",
      guestMatch: { color: "black" },
      revision: 2,
    });
  });

  it("discards metadata read before a consolidated commit notification", async () => {
    const { room, inviteId, source } = await fixture(false);
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const results = await runInDurableObject(room, async (instance) => {
      let began!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => (began = resolve));
      const blocked = new Promise<void>((resolve) => (release = resolve));
      const mutable = instance as unknown as {
        inviteReader: () => Promise<unknown>;
        inviteChannels: { invalidate(): void };
      };
      const invalidated = Promise.withResolvers<void>();
      const invalidate = mutable.inviteChannels.invalidate.bind(
        mutable.inviteChannels,
      );
      vi.spyOn(mutable.inviteChannels, "invalidate").mockImplementationOnce(
        () => {
          invalidate();
          invalidated.resolve();
        },
      );
      let first = true;
      mutable.inviteReader = async () => {
        const captured = inviteDocumentFixture(structuredClone(source.invite));
        if (first) {
          first = false;
          began();
          await blocked;
        }
        return captured;
      };
      const older = instance.readMetadata(inviteId);
      await entered;
      try {
        source.invite.guestId = "guest-login";
        const notification = instance.notifySessionCommitted(inviteId);
        await invalidated.promise;
        release();
        await notification;
      } finally {
        release();
      }
      return [await older, await instance.readMetadata(inviteId)];
    });
    for (const result of results) {
      expect(result).toMatchObject({
        status: "ok",
        snapshot: { guestId: "guest-login", revision: 2 },
      });
    }
  });

  it("invalidates an unsubscribed room without an unnecessary source read", async () => {
    const { room, inviteId, source } = await fixture(false);
    await room.readMatches(inviteId, inviteId);
    const reads = source.metadataReads;
    source.invite.guestId = "guest-login";
    await room.notifySessionCommitted(inviteId);
    expect(source.metadataReads).toBe(reads);
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      status: "ok",
      snapshot: { guestPlayerId: "guest-login" },
    });
    expect(source.metadataReads).toBe(reads + 1);
  });

  it.each(["invite", "match-sync"])(
    "completes the session notification admission when %s snapshots keep changing",
    async (stage) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      const { room, inviteId, source } = await fixture(false);
      const channel = await connect(room, inviteId);
      await channel.snapshot();
      setMatch(source, `host-login/${inviteId}`, { ...match, fen: "latest" });
      await runInDurableObject(room, async (instance) => {
        const target = instance as unknown as RefreshComponents & {
          inviteReader: () => Promise<unknown>;
        };
        if (stage === "invite") {
          const read = target.inviteReader;
          vi.spyOn(target, "inviteReader").mockImplementation(() => {
            target.inviteChannels.invalidate();
            return read();
          });
        } else {
          source.read = async (id, matchId) => {
            source.epoch++;
            return source.matches.get(`${id}/${matchId}`) ?? null;
          };
        }
        const before = await socketAdmissionRows();
        await expect(instance.notifySessionCommitted(inviteId)).rejects.toThrow(
          `${stage}-source-kept-changing`,
        );
        expect(await socketAdmissionRows()).toEqual(before);
      });
      delete source.read;
      await install(room, source);
      expect(await runNextAlarm(room)).toBe(true);
      expect(await channel.snapshot()).toMatchObject({
        hostMatch: { fen: "latest" },
      });
    },
  );

  it("retains a parallel reader failure after another subscriber exhausts its retries", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { room, inviteId, source } = await fixture(false);
    addRematches(source, inviteId, 1);
    for (const matchId of [inviteId, `${inviteId}1`]) {
      const channel = await connect(room, inviteId, matchId);
      await channel.snapshot();
      setMatch(source, `host-login/${matchId}`, { ...match, fen: "latest" });
    }
    const failure = new Error("source-offline");
    source.read = async () => {
      throw failure;
    };
    await runInDurableObject(room, async (instance) => {
      const { matchSync } = instance as unknown as RefreshComponents;
      vi.spyOn(matchSync, "read").mockRejectedValueOnce(
        new SnapshotRetryExhausted("match-sync"),
      );
      const existing = new Set(
        (await socketAdmissionRows()).map((row) => row.operation_id),
      );
      await expect(instance.notifySessionCommitted(inviteId)).rejects.toBe(
        failure,
      );
      const added = (await socketAdmissionRows()).filter(
        (row) => !existing.has(row.operation_id),
      );
      expect(added).toMatchObject([
        { kind: "rpc", status: "blocked", failure_code: "operation-failed" },
      ]);
    });
  });

  it("repairs a failed inline commit refresh with the persisted alarm", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { room, inviteId, source } = await fixture(false);
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    source.invite.guestId = "guest-login";
    setMatch(source, `guest-login/${inviteId}`, { ...match, color: "black" });
    await runInDurableObject(room, (instance) => {
      const mutable = instance as unknown as {
        inviteReader: () => Promise<unknown>;
      };
      mutable.inviteReader = async () => {
        throw new Error("source-offline");
      };
    });
    const failure = await runInDurableObject(room, async (instance) => {
      try {
        await instance.notifySessionCommitted(inviteId);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : "unknown";
      }
    });
    expect(failure).toBe("source-offline");
    expect(channel.socket.readyState).toBe(WebSocket.OPEN);
    expect(
      await runInDurableObject(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBe(Date.now());
    await install(room, source);
    expect(await runNextAlarm(room)).toBe(true);
    expect(await channel.snapshot()).toMatchObject({
      guestPlayerId: "guest-login",
      guestMatch: { color: "black" },
      revision: 2,
    });
  });

  it("refreshes match metadata without reading wagers", async () => {
    const { room, inviteId, source } = await fixture();
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      status: "ok",
    });
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const reads = source.metadataReads;
    await room.notifyMetadataChanged(inviteId);
    await runNextAlarm(room);
    expect(source.metadataReads).toBeGreaterThan(reads);
    await evictDurableObject(room);
    await install(room, source);
    await runNextAlarm(room);
    expect(source.wagerReads).toBe(0);
  });

  it("sanitizes, shares reads and persists revisions across eviction", async () => {
    const { room, inviteId, source } = await fixture();
    const first = await room.readMatches(inviteId, inviteId);
    expect(first).toMatchObject({
      status: "ok",
      snapshot: { revision: 1, hostMatch: publicMatchFixture(match) },
    });
    expect(
      first.status === "ok" && first.snapshot.hostMatch,
    ).not.toHaveProperty("sessionCreation");
    const [same, again] = await Promise.all([
      room.readMatches(inviteId, inviteId),
      room.readMatches(inviteId, inviteId),
    ]);
    expect(same).toEqual(first);
    expect(again).toEqual(first);
    expect(source.reads).toHaveLength(2);
    await room.notifyMatchesChanged(inviteId, [inviteId]);
    expect(await room.readMatches(inviteId, inviteId)).toEqual(first);
    setMatch(source, `host-login/${inviteId}`, {
      ...match,
      flatMovesString: "a-b",
      fen: "later",
    });
    await evictDurableObject(room);
    await install(room, source);
    const latest = await room.readMatches(inviteId, inviteId);
    expect(latest).toMatchObject({
      status: "ok",
      snapshot: { revision: 2, hostMatch: { fen: "later" } },
    });
    expect(
      await runInDurableObject(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBeNull();
  });

  it("publishes both appended histories while legacy listeners receive the complete pair", async () => {
    const { room, inviteId, source } = await fixture();
    await enableLegacyMatchSockets(room);
    const modern = await connect(room, inviteId);
    const legacy = await connect(room, inviteId, inviteId, {
      "Sec-WebSocket-Protocol": MATCH_SYNC_LEGACY_SOCKET_PROTOCOL,
    });
    const first = await modern.snapshot();
    expect(await legacy.snapshot()).toEqual(first);
    setMatch(source, `host-login/${inviteId}`, {
      ...match,
      fen: "advanced",
      flatMovesString: "x-y",
    });
    setMatch(source, `guest-login/${inviteId}`, {
      ...match,
      color: "black",
      fen: "replied",
      flatMovesString: "z",
    });
    await runInDurableObject(room, async (instance, state) => {
      const { matchSync } = instance as unknown as { matchSync: MatchSyncRoom };
      const exec = vi.spyOn(state.storage.sql, "exec");
      try {
        await matchSync.publishMove(inviteId, inviteId);
        expect(
          exec.mock.calls.some(([sql]) =>
            /^SELECT (?:\*|.*snapshot_json) FROM match_sync_snapshots_canonical/.test(
              sql,
            ),
          ),
        ).toBe(false);
      } finally {
        exec.mockRestore();
      }
    });
    const patch: unknown = JSON.parse(await modern.read());
    if (!isMatchSyncUpdate(patch) || patch.type !== "delta")
      throw new Error("expected-match-delta");
    expect(patch).toMatchObject({
      host: { from: 0, append: "x-y" },
      guest: { from: 0, append: "z" },
    });
    const current = applyMatchSyncDelta(first, patch);
    expect(current).not.toBeNull();
    expect(JSON.parse(await legacy.read())).toEqual({
      type: "snapshot",
      schemaVersion: 1,
      snapshot: current,
    });
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      status: "ok",
      snapshot: current,
    });
  });

  it("delivers guest creation, moves, timer and status updates and supports read-only heartbeat", async () => {
    const { room, inviteId, source } = await fixture(false);
    const channel = await connect(room, inviteId);
    expect(await channel.snapshot()).toMatchObject({
      guestPlayerId: null,
      guestMatch: null,
    });
    source.invite.guestId = "guest-login";
    setMatch(source, `guest-login/${inviteId}`, { ...match, color: "black" });
    await room.notifyMetadataChanged(inviteId);
    await runNextAlarm(room);
    expect(await channel.snapshot()).toMatchObject({
      guestPlayerId: "guest-login",
      guestMatch: { color: "black" },
      revision: 2,
    });
    setMatch(source, `guest-login/${inviteId}`, {
      ...match,
      color: "black",
      flatMovesString: "a-z-b",
      fen: "later",
      timer: { state: "finished" },
      status: "surrendered",
    });
    await room.notifyMatchesChanged(inviteId, [inviteId]);
    await runNextAlarm(room);
    expect(await channel.snapshot()).toMatchObject({
      guestMatch: {
        flatMovesString: "a-z-b",
        timer: { state: "finished" },
        status: "surrendered",
      },
      revision: 3,
    });
    channel.socket.send(REACTION_HEARTBEAT_REQUEST);
    expect(await channel.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
    expect(JSON.parse(await channel.read())).toEqual({
      schemaVersion: 2,
      type: "revision",
      inviteId,
      matchId: inviteId,
      revision: 3,
    });
    const closed = new Promise<CloseEvent>((resolve) =>
      channel.socket.addEventListener("close", resolve, { once: true }),
    );
    channel.socket.send(JSON.stringify({ type: "move" }));
    expect(await closed).toMatchObject({
      code: 1008,
      reason: "Reaction sockets are receive-only",
    });
  });

  it("repairs lost notifications after five seconds and stops after the last subscriber", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const due = await runInDurableObject(room, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(due).toBe(now + MATCH_SYNC_REPAIR_MS);
    setMatch(source, `guest-login/${inviteId}`, {
      ...match,
      color: "black",
      fen: "changed",
      flatMovesString: "x",
    });
    const initialReads = source.reads.length;
    clock.mockReturnValue(now + MATCH_SYNC_REFRESH_MS);
    await runDurableObjectAlarm(room);
    expect(source.reads).toHaveLength(initialReads);
    expect(channel.messages).toHaveLength(0);
    await runNextAlarm(room);
    expect(await channel.snapshot()).toMatchObject({
      revision: 2,
      guestMatch: { fen: "changed" },
    });
    await close(channel.socket);
    const reads = source.reads.length;
    await runNextAlarm(room);
    expect(source.reads).toHaveLength(reads);
    expect(
      await runInDurableObject(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBeNull();
  });

  it.each(["joins", "closes", "expires", "is admitting"] as const)(
    "rechecks subscriptions after awaited repairs when a later subscriber %s",
    async (change) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const { room, inviteId, source } = await fixture();
      addRematches(source, inviteId, 4);
      const matchIds = [
        inviteId,
        ...Array.from({ length: 4 }, (_, index) => `${inviteId}${index + 1}`),
      ];
      for (const matchId of matchIds.slice(0, 4)) {
        const channel = await connect(room, inviteId, matchId, {
          "X-Mons-Match-Role": "spectator",
          "X-Mons-Match-Actor": "",
          "X-Mons-Match-Authenticated": "0",
        });
        await channel.snapshot();
      }
      const laterMatchId = matchIds[4]!;
      if (change === "closes" || change === "expires") {
        const laterChannel = await connect(room, inviteId, laterMatchId, {
          "X-Mons-Session-Expires-At": String(now + 1_000),
        });
        await laterChannel.snapshot();
      } else {
        await room.readMatches(inviteId, laterMatchId);
      }
      await runInDurableObject(room, async (instance, state) => {
        for (const [index, matchId] of matchIds.entries()) {
          state.storage.sql.exec(
            "UPDATE match_sync_snapshots_canonical SET next_at_ms = ? WHERE match_id = ?",
            now - matchIds.length + index,
            matchId,
          );
        }
        const target = instance as unknown as {
          matchSync: {
            readSyncState: SyncReader;
            alarm: () => Promise<void>;
            admissions: Map<string, number>;
          };
        };
        const readSyncState = target.matchSync.readSyncState;
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let joinedChannel: Awaited<ReturnType<typeof connect>> | undefined;
        let blocked = 0;
        target.matchSync.readSyncState = async (input) => {
          if (input.matchId !== laterMatchId) {
            if (++blocked === 4) started.resolve();
            await release.promise;
          }
          return readSyncState(input);
        };
        const repairing = target.matchSync.alarm();
        try {
          await Promise.race([
            started.promise,
            repairing.then(() => {
              throw new Error("alarm-completed-before-repairs-blocked");
            }),
          ]);
          if (change === "joins") {
            joinedChannel = await connect(instance, inviteId, laterMatchId);
            await joinedChannel.snapshot();
            setMatch(source, `host-login/${laterMatchId}`, {
              ...match,
              fen: "joined-during-repair",
            });
          } else if (change === "closes") {
            const socket = state
              .getWebSockets("channel:matches")
              .find(
                (candidate) =>
                  candidate.deserializeAttachment().matchId === laterMatchId,
              )!;
            await instance.webSocketClose(socket);
          } else if (change === "expires") {
            clock.mockReturnValue(now + 1_000);
          } else {
            target.matchSync.admissions.set(laterMatchId, 1);
          }
          const reads = source.revisionReads.filter(
            (matchId) => matchId === laterMatchId,
          ).length;
          release.resolve();
          await repairing;
          expect(
            source.revisionReads.filter((matchId) => matchId === laterMatchId),
          ).toHaveLength(reads + (change === "joins" ? 1 : 0));
          const due = state.storage.sql
            .exec<{ next_at_ms: number | null }>(
              "SELECT next_at_ms FROM match_sync_snapshots_canonical WHERE match_id = ?",
              laterMatchId,
            )
            .one().next_at_ms;
          expect(due).toBe(
            change === "joins" || change === "is admitting"
              ? Date.now() + MATCH_SYNC_REPAIR_MS
              : null,
          );
          if (joinedChannel) {
            expect(await joinedChannel.snapshot()).toMatchObject({
              hostMatch: { fen: "joined-during-repair" },
            });
          }
        } finally {
          release.resolve();
          try {
            await repairing;
          } finally {
            target.matchSync.readSyncState = readSyncState;
            target.matchSync.admissions.delete(laterMatchId);
            if (joinedChannel) {
              sockets.splice(sockets.indexOf(joinedChannel.socket), 1);
              await close(joinedChannel.socket);
            }
          }
        }
      });
    },
  );

  it("shares one metadata read when match and metadata repairs are due together", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const metadata = await room.readMetadata(inviteId);
    if (metadata.status !== "ok") throw new Error("metadata-missing");
    const metadataChannel = accept(
      await room.fetch(
        new Request("https://room.internal/metadata/socket", {
          headers: {
            Upgrade: "websocket",
            "Sec-WebSocket-Protocol": INVITE_METADATA_SOCKET_PROTOCOL,
            "X-Mons-Metadata-Invite": inviteId,
            "X-Mons-Metadata-Role": "spectator",
            "X-Mons-Metadata-IP": "192.0.2.2",
            "X-Mons-Metadata-Revision": String(metadata.snapshot.revision),
            "X-Mons-Metadata-Protected": "0",
            "X-Mons-Metadata-Authenticated": "0",
          },
        }),
      ),
    );
    await metadataChannel.read();
    const reads = source.metadataReads;
    const matchReads = source.reads.length;
    source.invite.hostRematches = "1";
    await runNextAlarm(room);
    expect(
      JSON.parse(await metadataChannel.read()).snapshot.hostRematches,
    ).toEqual({ state: "open", indices: [1] });
    expect(source.metadataReads).toBe(reads + 1);
    expect(source.reads).toHaveLength(matchReads + 2);
    await close(channel.socket);
    await runNextAlarm(room);
    const next = await runInDurableObject(room, (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(next).not.toBeNull();
  });

  it.each(["reader", "digest"] as const)(
    "refreshes cached metadata and matches during the same alarm while the wager %s is blocked",
    async (blockedWork) => {
      const now = Date.now() + 60_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const { room, inviteId, source } = await fixture(false);
      const channel = await connect(room, inviteId);
      await channel.snapshot();
      await runInDurableObject(room, (instance) => {
        const mutable = instance as unknown as {
          wagerReader: () => Promise<[]>;
        };
        mutable.wagerReader = async () => [];
      });
      const inviteChannels = await Promise.all(
        (["Metadata", "Wagers"] as const).map(async (name) => {
          const client = accept(
            await room.fetch(
              new Request(
                `https://room.internal/${name.toLowerCase()}/socket`,
                {
                  headers: {
                    Upgrade: "websocket",
                    "Sec-WebSocket-Protocol":
                      name === "Metadata"
                        ? INVITE_METADATA_SOCKET_PROTOCOL
                        : INVITE_WAGERS_SOCKET_PROTOCOL,
                    [`X-Mons-${name}-Invite`]: inviteId,
                    [`X-Mons-${name}-Role`]: "host",
                    [`X-Mons-${name}-Actor`]: "host-login",
                    [`X-Mons-${name}-IP`]: "192.0.2.1",
                    [`X-Mons-${name}-Revision`]: "1",
                    [`X-Mons-${name}-Protected`]: "0",
                    [`X-Mons-${name}-Authenticated`]: "1",
                    ...socketTestSessionHeaders(),
                  },
                },
              ),
            ),
          );
          await client.read();
          return client;
        }),
      );
      const metadataChannel = inviteChannels[0]!;
      clock.mockReturnValue(now + MATCH_SYNC_REPAIR_MS);
      expect(await room.readMetadata(inviteId)).toMatchObject({
        status: "ok",
        snapshot: { guestId: null, revision: 1 },
      });
      source.invite.guestId = "guest-login";
      setMatch(source, `guest-login/${inviteId}`, {
        ...match,
        color: "black",
      });
      await runInDurableObject(room, async (instance, state) => {
        let began!: () => void;
        let release!: () => void;
        const entered = new Promise<void>((resolve) => (began = resolve));
        const blocked = new Promise<void>((resolve) => (release = resolve));
        const metadataSend = vi.spyOn(
          state.getWebSockets("channel:metadata")[0]!,
          "send",
        );
        const matchSend = vi.spyOn(
          state.getWebSockets("channel:matches")[0]!,
          "send",
        );
        let restoreDigest: (() => void) | undefined;
        if (blockedWork === "reader") {
          const mutable = instance as unknown as {
            wagerReader: () => Promise<[]>;
          };
          mutable.wagerReader = async () => {
            began();
            await blocked;
            return [];
          };
        } else {
          const digest = crypto.subtle.digest.bind(crypto.subtle);
          const digestSpy = vi
            .spyOn(crypto.subtle, "digest")
            .mockImplementation(async (...args) => {
              began();
              await blocked;
              return digest(...args);
            });
          restoreDigest = () => digestSpy.mockRestore();
        }
        let settled = false;
        const alarm = instance.alarm().finally(() => {
          settled = true;
        });
        try {
          await Promise.race([
            entered,
            alarm.then(() => {
              throw new Error("alarm-completed-before-wager-work");
            }),
          ]);
          await expect
            .poll(() => [
              metadataSend.mock.calls.length,
              matchSend.mock.calls.length,
            ])
            .toEqual([1, 1]);
          expect(settled).toBe(false);
        } finally {
          release();
          await alarm;
          metadataSend.mockRestore();
          matchSend.mockRestore();
          restoreDigest?.();
        }
      });
      expect(JSON.parse(await metadataChannel!.read()).snapshot).toMatchObject({
        guestId: "guest-login",
        revision: 2,
      });
      expect(await channel.snapshot()).toMatchObject({
        guestPlayerId: "guest-login",
        guestMatch: { color: "black" },
        revision: 2,
      });
    },
  );

  it("rechecks access at the repair deadline with only match subscribers", async () => {
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const closed = new Promise<CloseEvent>((resolve) =>
      channel.socket.addEventListener("close", resolve, { once: true }),
    );
    source.invite.hostId = "replacement-login";
    await runNextAlarm(room);
    expect((await closed).code).toBe(1008);
    expect(channel.messages).toHaveLength(0);
    expect(source.metadataReads).toBe(2);
  });

  it("replaces in-flight stale source reads before returning a coalesced snapshot", async () => {
    const { room, inviteId, source } = await fixture();
    await runInDurableObject(room, async (instance) => {
      let started!: () => void;
      let release!: () => void;
      const began = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let paused = false;
      source.read = async (playerId, matchId) => {
        const current = structuredClone(
          source.matches.get(`${playerId}/${matchId}`) ?? null,
        );
        if (!paused && playerId === "host-login") {
          paused = true;
          started();
          await gate;
        }
        return current;
      };
      const first = instance.readMatches(inviteId, inviteId);
      await began;
      setMatch(source, `host-login/${inviteId}`, {
        ...match,
        fen: "newest",
        flatMovesString: "a",
      });
      await instance.notifyMatchesChanged(inviteId, [inviteId]);
      const second = instance.readMatches(inviteId, inviteId);
      release();
      const results = await Promise.all([first, second]);
      expect(results[0]!).toEqual(results[1]!);
      expect(results[0]!).toMatchObject({
        status: "ok",
        snapshot: { revision: 1, hostMatch: { fen: "newest" } },
      });
    });
  });

  for (const failure of ["metadata", "pair"] as const) {
    it(`retries a transient ${failure} read without closing its active socket`, async () => {
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      await channel.snapshot();
      setMatch(source, `host-login/${inviteId}`, {
        ...match,
        fen: "recovered",
        flatMovesString: "a",
      });
      let attempts = 0;
      await runInDurableObject(room, async (instance) => {
        const mutable = instance as unknown as {
          matchSync: {
            dependencies: {
              readMetadata: (inviteId: string) => Promise<unknown>;
            };
            readSyncState: SyncReader;
          };
        };
        if (failure === "metadata") {
          const metadata = await instance.readMetadata(inviteId);
          mutable.matchSync.dependencies.readMetadata = async () => {
            if (++attempts === 1) throw new Error("temporary-invite-read");
            return metadata;
          };
        } else {
          const readSyncState = mutable.matchSync.readSyncState;
          mutable.matchSync.readSyncState = async (input) => {
            if (++attempts === 1) throw new Error("temporary-pair-read");
            return readSyncState(input);
          };
        }
        await instance.notifyMatchesChanged(inviteId, [inviteId]);
        expect(await instance.readMatches(inviteId, inviteId)).toMatchObject({
          status: "ok",
          snapshot: { revision: 2, hostMatch: { fen: "recovered" } },
        });
      });
      expect(attempts).toBe(2);
      expect(await channel.snapshot()).toMatchObject({
        revision: 2,
        hostMatch: { fen: "recovered" },
      });
      expect(channel.socket.readyState).toBe(WebSocket.OPEN);
    });
  }

  it.each(["notification", "alarm"] as const)(
    "keeps healthy sockets through a pending transition and recovers by %s",
    async (recovery) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      const { room, inviteId, source } = await fixture(false);
      const channel = await connect(room, inviteId);
      const initial = await channel.snapshot();
      let fenced = true;
      let attempts = 0;
      await runInDurableObject(room, (instance) => {
        const mutable = instance as unknown as {
          matchSync: {
            dependencies: {
              readMetadata: (inviteId: string) => Promise<unknown>;
            };
          };
        };
        const readMetadata = mutable.matchSync.dependencies.readMetadata;
        mutable.matchSync.dependencies.readMetadata = async (id) => {
          if (fenced) {
            attempts++;
            throw new GameSessionTransitionFailure("resource-pending");
          }
          return readMetadata(id);
        };
      });
      source.invite.guestId = "guest-login";
      setMatch(source, `guest-login/${inviteId}`, {
        ...match,
        color: "black",
      });
      await room.notifyMetadataChanged(inviteId);
      await runNextAlarm(room);
      expect(attempts).toBe(3);
      expect(channel.messages).toHaveLength(0);
      expect(channel.socket.readyState).toBe(WebSocket.OPEN);
      await runInDurableObject(room, async (instance, state) => {
        const saved = state.storage.sql
          .exec<{ snapshot_json: string; next_at_ms: number }>(
            "SELECT snapshot_json, next_at_ms FROM match_sync_snapshots_canonical WHERE match_id = ?",
            inviteId,
          )
          .one();
        expect(JSON.parse(saved.snapshot_json)).toEqual(initial);
        expect(saved.next_at_ms).toBe(Date.now() + MATCH_SYNC_REPAIR_MS);
        expect(await state.storage.getAlarm()).toBe(saved.next_at_ms);
        await expect(instance.readMatches(inviteId, inviteId)).rejects.toThrow(
          "game-session-transition-resource-pending",
        );
      });
      expect(attempts).toBe(6);
      await runDurableObjectAlarm(room);
      expect(attempts).toBe(6);
      expect(channel.messages).toHaveLength(0);
      expect(channel.socket.readyState).toBe(WebSocket.OPEN);
      fenced = false;
      if (recovery === "notification")
        await room.notifyMetadataChanged(inviteId);
      await runNextAlarm(room);
      expect(await channel.snapshot()).toMatchObject({
        revision: 2,
        guestPlayerId: "guest-login",
        guestMatch: { color: "black" },
      });
      expect(channel.socket.readyState).toBe(WebSocket.OPEN);
    },
  );

  it("does not retry malformed match snapshots as a transient source failure", async () => {
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    source.matches.set(`host-login/${inviteId}`, {
      ...match,
      fen: null,
    } as never);
    source.revisions.set(inviteId, (source.revisions.get(inviteId) ?? 0) + 1);
    const before = source.reads.length;
    const closed = new Promise<CloseEvent>((resolve) =>
      channel.socket.addEventListener("close", resolve, { once: true }),
    );
    await room.notifyMatchesChanged(inviteId, [inviteId]);
    await runNextAlarm(room);
    expect((await closed).code).toBe(1011);
    expect(source.reads.length - before).toBe(2);
    expect(channel.messages).toHaveLength(0);
  });

  it("preserves valid state on upstream failure and closes the socket for HTTP recovery", async () => {
    const { room, inviteId } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    const serializations = trackSnapshotSerialization(inviteId);
    let readSyncState!: SyncReader;
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as {
        matchSync: { readSyncState: SyncReader };
      };
      readSyncState = target.matchSync.readSyncState;
      target.matchSync.readSyncState = () => {
        throw new Error("source-offline");
      };
    });
    const closed = new Promise<CloseEvent>((resolve) =>
      channel.socket.addEventListener("close", resolve, { once: true }),
    );
    await room.notifyMatchesChanged(inviteId, [inviteId]);
    await runNextAlarm(room);
    expect((await closed).code).toBe(1011);
    expect(channel.messages).toHaveLength(0);
    const saved = await runInDurableObject(room, (_instance, state) =>
      state.storage.sql
        .exec<{ snapshot_json: string }>(
          "SELECT snapshot_json FROM match_sync_snapshots_canonical WHERE match_id = ?",
          inviteId,
        )
        .one(),
    );
    expect(JSON.parse(saved.snapshot_json)).toMatchObject({
      revision: 1,
      hostMatch: { fen: "initial" },
    });
    await runInDurableObject(room, async (instance) => {
      await expect(instance.readMatches(inviteId, inviteId)).rejects.toThrow(
        "source-offline",
      );
    });
    expect(serializations()).toBe(0);
    await runInDurableObject(room, (instance) => {
      const target = instance as unknown as {
        matchSync: { readSyncState: SyncReader };
      };
      target.matchSync.readSyncState = readSyncState;
    });
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      status: "ok",
      snapshot: { revision: 1 },
    });
    expect(serializations()).toBeGreaterThan(0);
  });

  for (const completion of ["success", "failure"] as const) {
    it(`discards a legacy ${completion} after source activation without closing live sockets`, async () => {
      const { room, inviteId, source } = await fixture();
      const channel = await connect(room, inviteId);
      expect(await channel.snapshot()).toMatchObject({ revision: 1 });
      await runInDurableObject(room, async (instance) => {
        let started!: () => void;
        let release!: () => void;
        const began = new Promise<void>((resolve) => {
          started = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let paused = false;
        const target = instance as unknown as {
          matchSync: { readSyncState: SyncReader };
        };
        const readSyncState = target.matchSync.readSyncState;
        target.matchSync.readSyncState = async (input) => {
          const value = await readSyncState(input);
          if (!paused) {
            paused = true;
            expect(value.status).toBe("unchanged");
            started();
            await gate;
            if (completion === "failure") throw new Error("retired-source");
          }
          return value;
        };
        await instance.notifyMatchesChanged(inviteId, [inviteId]);
        const pending = instance.readMatches(inviteId, inviteId);
        await began;
        setMatch(source, `host-login/${inviteId}`, {
          ...match,
          fen: "canonical",
          flatMovesString: "canonical-move",
        });
        source.epoch++;
        release();
        expect(await pending).toMatchObject({
          status: "ok",
          snapshot: { revision: 2, hostMatch: { fen: "canonical" } },
        });
      });
      expect(await channel.snapshot()).toMatchObject({
        revision: 2,
        hostMatch: { fen: "canonical" },
      });
      expect(channel.socket.readyState).toBe(WebSocket.OPEN);
    });
  }

  it("invalidates a recent cached snapshot when the source epoch changes", async () => {
    const { room, inviteId, source } = await fixture();
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      status: "ok",
      snapshot: { revision: 1 },
    });
    setMatch(source, `host-login/${inviteId}`, {
      ...match,
      fen: "activated",
      flatMovesString: "latest",
    });
    source.epoch++;
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      status: "ok",
      snapshot: { revision: 2, hostMatch: { fen: "activated" } },
    });
  });

  it("keeps registered rematches independent and rejects unknown matches before source reads", async () => {
    const { room, inviteId, source } = await fixture();
    source.invite.hostRematches = "1";
    const nextMatchId = `${inviteId}1`;
    setMatch(source, `host-login/${nextMatchId}`, match);
    const channel = await connect(room, inviteId, nextMatchId);
    expect(await channel.snapshot()).toMatchObject({
      matchId: nextMatchId,
      hostMatch: publicMatchFixture(match),
      guestMatch: null,
    });
    const reads = source.reads.length;
    expect(await room.readMatches(inviteId, `${inviteId}2`)).toEqual({
      status: "missing",
    });
    expect(source.reads).toHaveLength(reads);
    setMatch(source, `guest-login/${nextMatchId}`, {
      ...match,
      color: "black",
    });
    await room.notifyMatchesChanged(inviteId, [nextMatchId]);
    await runNextAlarm(room);
    expect(await channel.snapshot()).toMatchObject({
      matchId: nextMatchId,
      revision: 2,
      guestMatch: { color: "black" },
    });
    expect(await room.readMatches(inviteId, inviteId)).toMatchObject({
      status: "ok",
      snapshot: { revision: 1 },
    });
  });

  it("restores subscribed match identity and refreshes canonical data after hibernation", async () => {
    const { room, inviteId, source } = await fixture();
    const channel = await connect(room, inviteId);
    await channel.snapshot();
    await evictDurableObject(room);
    await install(room, source);
    setMatch(source, `guest-login/${inviteId}`, {
      ...match,
      color: "black",
      status: "surrendered",
    });
    await runNextAlarm(room);
    expect(await channel.snapshot()).toMatchObject({
      revision: 2,
      guestMatch: { status: "surrendered" },
    });
  });
});

beforeAll(activateCanonicalApplicationFixture);
