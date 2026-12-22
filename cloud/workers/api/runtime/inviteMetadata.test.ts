import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import {
  canonicalMatchEnvironment,
  runInCanonicalMatchRoom,
  evictCanonicalMatchRoom,
  runCanonicalMatchAlarm,
} from "./canonicalMatchTestFixture.ts";
import {
  INVITE_METADATA_REFRESH_MS,
  INVITE_METADATA_SOCKET_PROTOCOL,
  isInviteMetadataMessage,
} from "@mons/shared/invite-metadata";
import {
  REACTION_HEARTBEAT_REQUEST,
  REACTION_HEARTBEAT_RESPONSE,
} from "@mons/shared/reactions";
import { env as rawEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InviteChannelsRoom } from "../src/inviteChannelsRoom.ts";
import { socketTestSessionHeaders } from "../test/socketTestSession.ts";
import { reactionSocketTestHeaders } from "./presentationStorageFixture.ts";

type Room = DurableObjectStub<
  import("../src/inviteReactions.ts").InviteReactions
>;
type Source = {
  value: unknown;
  reads: number;
  wagerReads: number;
  read?: () => Promise<unknown>;
};

const rooms: Room[] = [];
const sockets: WebSocket[] = [];
const env = canonicalMatchEnvironment(rawEnv);
const invite = inviteDocumentFixture({
  hostId: "host-login",
  hostColor: "white",
  guestId: "guest-login",
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function advanceToAlarm(room: Room): Promise<void> {
  const scheduled = await runInCanonicalMatchRoom(room, (_instance, state) =>
    state.storage.getAlarm(),
  );
  if (scheduled !== null)
    vi.spyOn(Date, "now").mockReturnValue(Math.max(Date.now(), scheduled));
}

async function runScheduledAlarm(room: Room): Promise<boolean> {
  await advanceToAlarm(room);
  return runCanonicalMatchAlarm(room);
}

async function installSource(room: Room, source: Source) {
  await runInCanonicalMatchRoom(room, (instance) => {
    const target = instance as unknown as {
      inviteReader: (inviteId: string) => Promise<unknown>;
      wagerReader: () => Promise<never>;
    };
    target.inviteReader = async () => {
      source.reads++;
      return source.read ? await source.read() : source.value;
    };
    target.wagerReader = async () => {
      source.wagerReads++;
      throw new Error("unexpected-wager-read");
    };
  });
}

async function fixture(value: unknown = invite) {
  const inviteId = `metadata-${crypto.randomUUID()}`;
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  const source: Source = { value, reads: 0, wagerReads: 0 };
  rooms.push(room);
  await installSource(room, source);
  const reactionHeaders = await reactionSocketTestHeaders(room, inviteId);
  return { inviteId, room, source, reactionHeaders };
}

function acceptSocket(response: Response) {
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const messages: string[] = [];
  const readers: ((value: string) => void)[] = [];
  socket.addEventListener("message", (event) => {
    const value = String(event.data);
    const reader = readers.shift();
    if (reader) reader(value);
    else messages.push(value);
  });
  socket.accept();
  sockets.push(socket);
  return {
    socket,
    messages,
    read: () =>
      messages.length
        ? Promise.resolve(messages.shift()!)
        : new Promise<string>((resolve) => readers.push(resolve)),
  };
}

function metadataRequest(
  inviteId: string,
  overrides: Record<string, string> = {},
) {
  return new Request("https://room.internal/metadata/socket", {
    headers: {
      Upgrade: "websocket",
      "Sec-WebSocket-Protocol": INVITE_METADATA_SOCKET_PROTOCOL,
      "X-Mons-Metadata-Invite": encodeURIComponent(inviteId),
      "X-Mons-Metadata-Role": "spectator",
      "X-Mons-Metadata-IP": "192.0.2.1",
      "X-Mons-Metadata-Revision": "1",
      "X-Mons-Metadata-Protected": "0",
      "X-Mons-Metadata-Authenticated": "0",
      ...socketTestSessionHeaders(),
      ...overrides,
    },
  });
}

async function metadataResponse(
  room: Room,
  inviteId: string,
  overrides: Record<string, string> = {},
) {
  return room.fetch(metadataRequest(inviteId, overrides));
}

async function closeSocket(socket: WebSocket) {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    const onClose = () => resolve();
    socket.addEventListener("close", onClose, { once: true });
    socket.close(1000, "Test complete");
    if (socket.readyState === WebSocket.CLOSED) {
      socket.removeEventListener("close", onClose);
      resolve();
    }
  });
}

afterEach(async () => {
  await Promise.all(
    rooms
      .splice(0)
      .map((room) =>
        runInCanonicalMatchRoom(room, (_instance, state) =>
          state.storage.deleteAlarm(),
        ),
      ),
  );
  await Promise.all(sockets.splice(0).map(closeSocket));
  vi.restoreAllMocks();
});

describe("durable invite metadata", () => {
  it("skips wager reads and hashing through metadata admission, notification and eviction recovery", async () => {
    const { room, inviteId, source } = await fixture();
    const digest = vi.spyOn(crypto.subtle, "digest");
    expect(await room.readMetadata(inviteId)).toMatchObject({ status: "ok" });
    const client = acceptSocket(await metadataResponse(room, inviteId));
    await client.read();
    source.value = {
      ...invite,
      hostRematches: { state: "open", indices: [1] },
    };
    await room.notifyMetadataChanged(inviteId);
    await runScheduledAlarm(room);
    expect(JSON.parse(await client.read()).snapshot.hostRematches).toEqual({
      state: "open",
      indices: [1],
    });
    await evictCanonicalMatchRoom(room);
    await installSource(room, source);
    source.value = {
      ...invite,
      hostRematches: { state: "open", indices: [1, 2] },
    };
    await runScheduledAlarm(room);
    expect(JSON.parse(await client.read()).snapshot.hostRematches).toEqual({
      state: "open",
      indices: [1, 2],
    });
    expect(source.wagerReads).toBe(0);
    expect(digest).not.toHaveBeenCalled();
  });

  it("persists monotonic sanitized snapshots while private-only changes leave the public revision unchanged", async () => {
    const { room, inviteId, source } = await fixture({
      ...invite,
      kind: "automatch",
      password: "do-not-publish",
      automatchOperationIds: { "host-login": crypto.randomUUID() },
    });
    const first = await room.readMetadata(inviteId);
    expect(first.status).toBe("ok");
    if (first.status !== "ok") return;
    expect(first.snapshot.revision).toBe(1);
    expect(first.snapshot).not.toHaveProperty("password");
    expect(first.snapshot).not.toHaveProperty("wagers");
    expect(first.snapshot).not.toHaveProperty("automatchOperationIds");
    source.value = invite;
    const unchanged = await room.readMetadata(inviteId);
    expect(unchanged.status).toBe("ok");
    if (unchanged.status !== "ok") return;
    expect(unchanged.snapshot).toEqual(first.snapshot);
    expect(unchanged.passwordProtected).toBe(false);
    source.value = {
      ...invite,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    };
    await evictCanonicalMatchRoom(room);
    await installSource(room, source);
    const changed = await room.readMetadata(inviteId);
    expect(changed.status).toBe("ok");
    if (changed.status !== "ok") return;
    expect(changed.snapshot).toMatchObject({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    });
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBeNull();
  });

  it("coalesces concurrent reads and rejects stale admission instead of sending an old welcome snapshot", async () => {
    const { room, inviteId, source } = await fixture();
    const result = await runInCanonicalMatchRoom(room, async (instance) => {
      const began = deferred();
      const release = deferred();
      source.read = async () => {
        const captured = source.value;
        began.resolve();
        await release.promise;
        return captured;
      };
      const channels = (
        instance as unknown as { inviteChannels: InviteChannelsRoom }
      ).inviteChannels;
      const reads = Promise.all([
        channels.readMetadata(inviteId),
        channels.readMetadata(inviteId),
        channels.readMetadata(inviteId),
      ]);
      await began.promise;
      const admission = channels.fetch(metadataRequest(inviteId), "metadata");
      source.value = {
        ...invite,
        hostRematches: { state: "open", indices: [1] },
        guestRematches: { state: "open", indices: [1] },
      };
      delete source.read;
      release.resolve();
      return { results: await reads, status: (await admission).status };
    });
    expect(result.results.every((value) => value.status === "ok")).toBe(true);
    expect(result.results[0]).toEqual(result.results[1]);
    expect(result.results[1]).toEqual(result.results[2]);
    expect(result.status).toBe(409);
    expect(source.reads).toBe(2);
    const client = acceptSocket(
      await metadataResponse(room, inviteId, {
        "X-Mons-Metadata-Revision": "2",
      }),
    );
    expect(JSON.parse(await client.read()).snapshot).toMatchObject({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    });
  });

  it.each(["metadata", "wagers"] as const)(
    "preserves committed metadata while an older %s read completes in the same invalidation generation",
    async (channel) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60 * 1_000);
      const { room, inviteId, source } = await fixture();
      const client = acceptSocket(
        await metadataResponse(room, inviteId, {
          "X-Mons-Metadata-Role": "guest",
          "X-Mons-Metadata-Actor": "guest-login",
          "X-Mons-Metadata-Authenticated": "1",
        }),
      );
      await client.read();
      const results = await runInCanonicalMatchRoom(room, async (instance) => {
        const mutable = instance as unknown as {
          inviteChannels: Pick<
            InviteChannelsRoom,
            "readMetadata" | "invalidationGeneration"
          > & {
            readMetadataSnapshot: (id: string) => Promise<unknown>;
          };
          matchSync: { notify: (id: string) => Promise<void> };
          wagerReader: () => Promise<[]>;
        };
        const notifying = deferred();
        const continueNotification = deferred();
        const reading = deferred();
        const continueRead = deferred();
        const originalNotify = mutable.matchSync.notify.bind(mutable.matchSync);
        const notify = vi
          .spyOn(mutable.matchSync, "notify")
          .mockImplementation(async (id) => {
            await originalNotify(id);
            notifying.resolve();
            await continueNotification.promise;
          });
        mutable.wagerReader = async () => {
          source.wagerReads++;
          return [];
        };
        const committed = instance.notifySessionCommitted(inviteId);
        await notifying.promise;
        const generation = mutable.inviteChannels.invalidationGeneration();
        const reads = source.reads;
        source.value = {
          ...invite,
          hostRematches: { state: "open", indices: [1] },
        };
        source.read = async () => {
          const captured = source.value;
          reading.resolve();
          await continueRead.promise;
          return captured;
        };
        const older =
          channel === "metadata"
            ? instance.readMetadata(inviteId)
            : instance.readWagers(inviteId);
        await reading.promise;
        const refreshing = deferred();
        const originalRefresh =
          mutable.inviteChannels.readMetadataSnapshot.bind(
            mutable.inviteChannels,
          );
        const refresh = vi
          .spyOn(mutable.inviteChannels, "readMetadataSnapshot")
          .mockImplementation((...args) => {
            const pending = originalRefresh(...args);
            refreshing.resolve();
            return pending;
          });
        try {
          source.value = {
            ...invite,
            hostRematches: { state: "open", indices: [1, 2] },
          };
          delete source.read;
          continueNotification.resolve();
          await refreshing.promise;
          expect(source.reads - reads).toBe(1);
          continueRead.resolve();
          const original = await older;
          await committed;
          const cached = await mutable.inviteChannels.readMetadata(
            inviteId,
            true,
          );
          return {
            original,
            cached,
            generation,
            finalGeneration: mutable.inviteChannels.invalidationGeneration(),
            reads: source.reads - reads,
          };
        } finally {
          continueNotification.resolve();
          continueRead.resolve();
          notify.mockRestore();
          refresh.mockRestore();
          await Promise.allSettled([committed, older]);
        }
      });
      const original = {
        status: "ok",
        snapshot: {
          hostRematches: { state: "open", indices: [1] },
          revision: 2,
        },
      };
      const committed = {
        status: "ok",
        snapshot: {
          hostRematches: { state: "open", indices: [1, 2] },
          revision: 3,
        },
      };
      expect(results.original).toMatchObject(
        channel === "metadata"
          ? original
          : { status: "ok", metadata: committed },
      );
      expect(results.cached).toMatchObject(committed);
      expect(results.finalGeneration).toBe(results.generation);
      expect(results.reads).toBe(channel === "wagers" ? 3 : 2);
      expect(source.wagerReads).toBe(channel === "wagers" ? 2 : 0);
      expect(JSON.parse(await client.read()).snapshot).toMatchObject({
        hostRematches: { state: "open", indices: [1] },
        revision: 2,
      });
      expect(JSON.parse(await client.read()).snapshot).toMatchObject({
        hostRematches: { state: "open", indices: [1, 2] },
        revision: 3,
      });
      client.socket.send(REACTION_HEARTBEAT_REQUEST);
      expect(await client.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
    },
  );

  it.each([
    {
      age: INVITE_METADATA_REFRESH_MS - 1,
      value: invite,
      statuses: Array<number>(8).fill(101),
      reads: 1,
    },
    {
      age: INVITE_METADATA_REFRESH_MS,
      value: null,
      statuses: [101, 404],
      reads: 2,
    },
  ])(
    "shares a canonical read across queued socket admissions only while fresh (age $age ms)",
    async ({ age, value, statuses, reads }) => {
      const { room, inviteId, source } = await fixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const result = await runInCanonicalMatchRoom(
        room,
        async (instance, state) => {
          const channels = (
            instance as unknown as { inviteChannels: InviteChannelsRoom }
          ).inviteChannels;
          const accept = state.acceptWebSocket.bind(state);
          vi.spyOn(state, "acceptWebSocket").mockImplementationOnce(
            (...args) => {
              accept(...args);
              source.value = value;
              clock.mockReturnValue(now + age);
            },
          );
          const responses = await Promise.all(
            statuses.map(() =>
              channels.fetch(metadataRequest(inviteId), "metadata"),
            ),
          );
          const clients = responses.flatMap((response) =>
            response.webSocket ? [response.webSocket] : [],
          );
          for (const socket of clients) socket.accept();
          await Promise.all(clients.map(closeSocket));
          return responses.map((response) => response.status);
        },
      );
      expect(result).toEqual(statuses);
      expect(source.reads).toBe(reads);
    },
  );

  it("arms recovery before admission and catches up cumulative rematch state after a missed notification and eviction", async () => {
    const { room, inviteId, source } = await fixture();
    await runInCanonicalMatchRoom(room, (instance, state) => {
      const target = instance as unknown as {
        inviteReader: (id: string) => Promise<unknown>;
      };
      target.inviteReader = async () => {
        source.reads++;
        expect(await state.storage.getAlarm()).not.toBeNull();
        return source.value;
      };
    });
    const client = acceptSocket(await metadataResponse(room, inviteId));
    await installSource(room, source);
    expect(isInviteMetadataMessage(JSON.parse(await client.read()))).toBe(true);
    const before = source.reads;
    source.value = {
      ...invite,
      hostRematches: { state: "ended", indices: [1, 2] },
      guestRematches: { state: "open", indices: [1, 2] },
    };
    await evictCanonicalMatchRoom(room);
    await installSource(room, source);
    expect(await runScheduledAlarm(room)).toBe(true);
    expect(source.reads).toBe(before + 1);
    expect(JSON.parse(await client.read()).snapshot).toMatchObject({
      revision: 2,
      hostRematches: { state: "ended", indices: [1, 2] },
      guestRematches: { state: "open", indices: [1, 2] },
    });
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).not.toBeNull();
  });

  it("returns notifications while a source read is pending and preserves their immediate successor alarm", async () => {
    let now = Date.now() + 24 * 60 * 60 * 1_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const { room, inviteId, source } = await fixture();
      const client = acceptSocket(await metadataResponse(room, inviteId));
      await client.read();
      now += INVITE_METADATA_REFRESH_MS;
      clock.mockReturnValue(now);
      const nextAlarm = await runInCanonicalMatchRoom(
        room,
        async (instance, state) => {
          const began = deferred();
          const release = deferred();
          source.read = async () => {
            const captured = source.value;
            began.resolve();
            await release.promise;
            return captured;
          };
          const reading = instance.alarm();
          await began.promise;
          source.value = {
            ...invite,
            hostRematches: { state: "open", indices: [1] },
          };
          await instance.notifyMetadataChanged(inviteId);
          const scheduled = await state.storage.getAlarm();
          delete source.read;
          release.resolve();
          await reading;
          return scheduled;
        },
      );
      expect(nextAlarm).toBe(now);
      expect(JSON.parse(await client.read()).snapshot.hostRematches).toEqual({
        state: "open",
        indices: [1],
      });
      expect(await runScheduledAlarm(room)).toBe(true);
      expect(
        await runInCanonicalMatchRoom(room, (_instance, state) =>
          state.storage.getAlarm(),
        ),
      ).toBe(now + INVITE_METADATA_REFRESH_MS);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps recovery scheduled across upstream failures, then stops after the final metadata subscriber closes", async () => {
    const { room, inviteId, source, reactionHeaders } = await fixture();
    const client = acceptSocket(await metadataResponse(room, inviteId));
    await client.read();
    const reaction = acceptSocket(
      await room.fetch("https://room.internal/socket", {
        headers: {
          ...reactionHeaders,
          Upgrade: "websocket",
        },
      }),
    );
    await reaction.read();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    source.read = async () => {
      throw new Error("offline");
    };
    expect(await runScheduledAlarm(room)).toBe(true);
    expect(errors).toHaveBeenCalledOnce();
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).not.toBeNull();
    delete source.read;
    source.value = {
      ...invite,
      guestRematches: { state: "open", indices: [1] },
    };
    expect(await runScheduledAlarm(room)).toBe(true);
    expect(JSON.parse(await client.read()).snapshot.guestRematches).toEqual({
      state: "open",
      indices: [1],
    });
    await closeSocket(client.socket);
    const reads = source.reads;
    expect(await runScheduledAlarm(room)).toBe(true);
    expect(source.reads).toBe(reads);
    expect(await runScheduledAlarm(room)).toBe(false);
    await room.notifyMetadataChanged(inviteId);
    expect(await runScheduledAlarm(room)).toBe(false);
    expect(reaction.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("checks authorization state again at admission and closes viewers whose access is revoked", async () => {
    const { room, inviteId, source } = await fixture();
    const watcher = acceptSocket(await metadataResponse(room, inviteId));
    await watcher.read();
    const host = acceptSocket(
      await metadataResponse(room, inviteId, {
        "X-Mons-Metadata-Role": "host",
        "X-Mons-Metadata-Actor": "host-login",
        "X-Mons-Metadata-Authenticated": "1",
      }),
    );
    await host.read();
    source.value = { ...invite, kind: "automatch", password: "private" };
    expect((await metadataResponse(room, inviteId)).status).toBe(409);
    const closed = new Promise<number>((resolve) =>
      watcher.socket.addEventListener("close", (event) => resolve(event.code), {
        once: true,
      }),
    );
    source.value = {
      ...invite,
      kind: "automatch",
      guestId: null,
      password: "private",
    };
    await runScheduledAlarm(room);
    expect(await closed).toBe(1008);
    expect(JSON.parse(await host.read()).snapshot.guestId).toBeNull();
    expect(host.socket.readyState).toBe(WebSocket.OPEN);
    expect(
      (
        await metadataResponse(room, inviteId, {
          "X-Mons-Metadata-Revision": "2",
          "X-Mons-Metadata-Protected": "1",
          "X-Mons-Metadata-Authenticated": "1",
        })
      ).status,
    ).toBe(403);
  });

  it("keeps reactions and presentations out of metadata sockets and answers their receive-only heartbeat", async () => {
    const { room, inviteId, source, reactionHeaders } = await fixture();
    const metadata = acceptSocket(await metadataResponse(room, inviteId));
    await metadata.read();
    const reactions = acceptSocket(
      await room.fetch("https://room.internal/socket", {
        headers: {
          ...reactionHeaders,
          Upgrade: "websocket",
        },
      }),
    );
    await reactions.read();
    await room.publish("host-login", {
      uuid: crypto.randomUUID(),
      kind: "yo",
      variation: 1,
      matchId: inviteId,
    });
    expect(JSON.parse(await reactions.read()).type).toBe("reaction");
    source.value = {
      ...invite,
      hostRematches: { state: "open", indices: [1] },
    };
    await runScheduledAlarm(room);
    expect(JSON.parse(await metadata.read()).type).toBe("snapshot");
    expect(metadata.messages).toEqual([]);
    expect(reactions.messages).toEqual([]);
    await evictCanonicalMatchRoom(room);
    metadata.socket.send(REACTION_HEARTBEAT_REQUEST);
    expect(await metadata.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
    const closed = new Promise<number>((resolve) =>
      metadata.socket.addEventListener(
        "close",
        (event) => resolve(event.code),
        {
          once: true,
        },
      ),
    );
    metadata.socket.send("publish");
    expect(await closed).toBe(1008);
  });

  it("reserves participant capacity even when only legacy channels are connected", async () => {
    const { room, inviteId, reactionHeaders } = await fixture();
    const metadata = await Promise.all(
      Array.from({ length: 248 }, async (_, index) =>
        acceptSocket(
          await metadataResponse(room, inviteId, {
            "X-Mons-Metadata-IP": `192.0.2.${Math.floor(index / 8)}`,
          }),
        ),
      ),
    );
    const reactions = await Promise.all(
      Array.from({ length: 232 }, async (_, index) =>
        acceptSocket(
          await room.fetch("https://room.internal/socket", {
            headers: {
              ...reactionHeaders,
              Upgrade: "websocket",
              "X-Mons-Reaction-IP": `192.0.2.${Math.floor(index / 8)}`,
            },
          }),
        ),
      ),
    );
    expect(
      (
        await metadataResponse(room, inviteId, {
          "X-Mons-Metadata-IP": "other",
        })
      ).status,
    ).toBe(429);
    const participants = await Promise.all(
      ["host", "guest"].flatMap((role) =>
        Array.from({ length: 4 }, async () => [
          acceptSocket(
            await metadataResponse(room, inviteId, {
              "X-Mons-Metadata-Role": role,
              "X-Mons-Metadata-Actor": `${role}-login`,
              "X-Mons-Metadata-Authenticated": "1",
            }),
          ),
          acceptSocket(
            await room.fetch("https://room.internal/socket", {
              headers: {
                ...reactionHeaders,
                Upgrade: "websocket",
                "X-Mons-Reaction-Role": role,
                ...socketTestSessionHeaders(),
              },
            }),
          ),
        ]),
      ),
    );
    await Promise.all(
      [...metadata, ...reactions, ...participants.flat()].map((client) =>
        client.read(),
      ),
    );
    expect(
      await runInCanonicalMatchRoom(
        room,
        (_instance, state) => state.getWebSockets().length,
      ),
    ).toBe(496);
    expect(
      (
        await room.fetch("https://room.internal/socket", {
          headers: {
            ...reactionHeaders,
            Upgrade: "websocket",
          },
        })
      ).status,
    ).toBe(429);
    expect((await metadataResponse(room, inviteId)).status).toBe(429);
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBeLessThanOrEqual(Date.now() + INVITE_METADATA_REFRESH_MS);
  }, 30_000);
});
