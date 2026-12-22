import {
  canonicalMatchEnvironment,
  runInCanonicalMatchRoom,
  evictCanonicalMatchRoom,
  runCanonicalMatchAlarm,
} from "./canonicalMatchTestFixture.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import { INVITE_METADATA_SOCKET_PROTOCOL } from "@mons/shared/invite-metadata";
import {
  INVITE_WAGERS_REFRESH_MS,
  INVITE_WAGERS_SOCKET_PROTOCOL,
} from "@mons/shared/invite-wagers";
import { MATCH_SYNC_SOCKET_PROTOCOL } from "@mons/shared/match-sync";
import {
  REACTION_HEARTBEAT_REQUEST,
  REACTION_HEARTBEAT_RESPONSE,
  REACTION_SOCKET_PROTOCOL,
} from "@mons/shared/reactions";
import { env as rawEnv } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationDataUnavailable } from "../src/applicationDataControl.ts";
import { collectD1Telemetry } from "../src/d1Telemetry.ts";
import type { InviteChannelsRoom } from "../src/inviteChannelsRoom.ts";
import { InviteReactions } from "../src/inviteReactions.ts";
import type { MatchSyncRoom } from "../src/matchSyncRoom.ts";
import { closeOnMaintenance, SocketSessions } from "../src/socketSession.ts";
import type {
  MatchStateSyncReadRequest,
  MatchStateSyncReadResult,
} from "../src/matchStateTypes.ts";
import { SOCKET_TEST_SESSION_ID } from "../test/socketTestSession.ts";
import {
  expectFailedSocketWelcome,
  socketAdmissionRows,
} from "./socketWelcomeFixture.ts";
import {
  seedHistoricalPresentations,
  reactionSocketTestHeaders,
} from "./presentationStorageFixture.ts";

type Channel = "reactions" | "presentation" | "metadata" | "wagers" | "matches";
type Room = DurableObjectStub<InviteReactions>;
const channels: Channel[] = [
  "reactions",
  "presentation",
  "metadata",
  "wagers",
  "matches",
];
const env = canonicalMatchEnvironment(rawEnv);
const rooms: Room[] = [];
const sockets: WebSocket[] = [];

type RoomDependencies = {
  inviteChannels: InviteChannelsRoom;
  inviteReader: () => Promise<unknown>;
  wagerReader: () => Promise<[]>;
  matchSync: Pick<MatchSyncRoom, "invalidateSource" | "notify"> & {
    readSyncState: (
      input: MatchStateSyncReadRequest,
    ) => Promise<MatchStateSyncReadResult>;
  };
};

async function fixture() {
  const inviteId = `session-${crypto.randomUUID()}`;
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  rooms.push(room);
  await runInCanonicalMatchRoom(room, (instance) => {
    const mutable = instance as unknown as RoomDependencies;
    mutable.inviteReader = async () =>
      inviteDocumentFixture({
        hostId: "host-login",
        guestId: "guest-login",
        hostColor: "white",
      });
    mutable.wagerReader = async () => [];
    const readMatch = (playerId: string) =>
      matchDocumentFixture({
        version: 2,
        color: playerId === "host-login" ? "white" : "black",
        emojiId: 1,
        aura: "none",
        gameVariant: "standard",
        fen: "initial",
        status: "",
        flatMovesString: "",
        timer: "",
      });
    mutable.matchSync.readSyncState = async (input) =>
      input.knownRevision === 1
        ? { epoch: input.epoch, revision: 1, status: "unchanged" }
        : {
            epoch: input.epoch,
            revision: 1,
            status: "changed",
            playerMatch: readMatch(input.playerId),
            opponentMatch:
              input.opponentId === null ? null : readMatch(input.opponentId),
          };
  });
  await seedHistoricalPresentations(room, inviteId, {
    "host-login": { emojiId: 1, aura: "none" },
    "guest-login": { emojiId: 2, aura: "none" },
  });
  await reactionSocketTestHeaders(room, inviteId);
  return { room, inviteId };
}

function request(
  channel: Channel,
  inviteId: string,
  authExpiresAtMs: number | null,
  overrides: Record<string, string | null> = {},
) {
  const authenticated = authExpiresAtMs !== null;
  const role = authenticated ? "host" : "spectator";
  const headers = new Headers({ Upgrade: "websocket" });
  let path = "/socket";
  if (channel === "reactions" || channel === "presentation") {
    headers.set("X-Mons-Reaction-Role", role);
    headers.set("Sec-WebSocket-Protocol", REACTION_SOCKET_PROTOCOL);
    headers.set("X-Mons-Presentation-Match", inviteId);
    headers.set("X-Mons-Presentation-Canonical", "1");
    headers.set(
      "X-Mons-Presentation-Actors",
      encodeURIComponent(JSON.stringify(["host-login", "guest-login"])),
    );
  } else {
    const name =
      channel === "metadata"
        ? "Metadata"
        : channel === "wagers"
          ? "Wagers"
          : "Match";
    path = `/${channel}/socket`;
    headers.set(
      "Sec-WebSocket-Protocol",
      channel === "metadata"
        ? INVITE_METADATA_SOCKET_PROTOCOL
        : channel === "wagers"
          ? INVITE_WAGERS_SOCKET_PROTOCOL
          : MATCH_SYNC_SOCKET_PROTOCOL,
    );
    headers.set(`X-Mons-${name}-Invite`, inviteId);
    headers.set(`X-Mons-${name}-Role`, role);
    headers.set(`X-Mons-${name}-Revision`, "1");
    headers.set(`X-Mons-${name}-Protected`, "0");
    headers.set(`X-Mons-${name}-Authenticated`, authenticated ? "1" : "0");
    if (authenticated) headers.set(`X-Mons-${name}-Actor`, "host-login");
    if (channel === "matches") headers.set("X-Mons-Match-Match", inviteId);
  }
  if (authenticated) {
    headers.set("X-Mons-Session-Id", SOCKET_TEST_SESSION_ID);
    headers.set("X-Mons-Session-Expires-At", String(authExpiresAtMs));
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) headers.delete(key);
    else headers.set(key, value);
  }
  return new Request(`https://room.internal${path}`, { headers });
}

function participantRoleHeaders(
  channel: Channel,
  role: "host" | "guest",
): Record<string, string> {
  if (channel === "reactions" || channel === "presentation")
    return { "X-Mons-Reaction-Role": role };
  const name =
    channel === "metadata"
      ? "Metadata"
      : channel === "wagers"
        ? "Wagers"
        : "Match";
  return {
    [`X-Mons-${name}-Role`]: role,
    [`X-Mons-${name}-Actor`]: `${role}-login`,
  };
}

async function connect(
  room: Room,
  channel: Channel,
  inviteId: string,
  authExpiresAtMs: number | null,
  overrides: Record<string, string | null> = {},
) {
  const response = await room.fetch(
    request(channel, inviteId, authExpiresAtMs, overrides),
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const messages: string[] = [];
  const readers: ((value: string) => void)[] = [];
  const closed = new Promise<number>((resolve) => {
    socket.addEventListener("close", (event) => resolve(event.code), {
      once: true,
    });
  });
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
  const welcome = await read();
  return { socket, messages, read, closed, response, welcome };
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
  await Promise.all(
    sockets.splice(0).map(async (socket) => {
      if (socket.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        socket.addEventListener("close", () => resolve(), { once: true });
        socket.close(1000, "Test complete");
        if (socket.readyState === WebSocket.CLOSED) resolve();
      });
    }),
  );
  vi.restoreAllMocks();
});

describe("socket session lifetime", () => {
  it.each(["metadata", "wagers", "matches"] as const)(
    "completes the preliminary %s read admission when snapshots keep changing",
    async (channel) => {
      const { room, inviteId } = await fixture();
      await runInCanonicalMatchRoom(room, async (instance) => {
        const target = instance as unknown as RoomDependencies;
        const read = {
          metadata: () => instance.readMetadata(inviteId),
          wagers: () => instance.readWagers(inviteId),
          matches: () => instance.readMatches(inviteId, inviteId),
        }[channel];
        const before = await socketAdmissionRows();
        if (channel === "matches") {
          const readSync = target.matchSync.readSyncState;
          vi.spyOn(target.matchSync, "readSyncState").mockImplementation(
            async (input) => {
              target.matchSync.invalidateSource();
              return readSync(input);
            },
          );
        } else {
          const readInvite = target.inviteReader;
          vi.spyOn(target, "inviteReader").mockImplementation(async () => {
            if (channel === "wagers") target.inviteChannels.invalidateWagers();
            else target.inviteChannels.invalidate();
            return readInvite();
          });
        }
        await expect(read()).rejects.toThrow("source-kept-changing");
        expect(await socketAdmissionRows()).toEqual(before);
      });
    },
  );

  it.each(["metadata", "invalidated match"])(
    "preserves failure evidence when the %s reader throws",
    async (channel) => {
      const { room, inviteId } = await fixture();
      await runInCanonicalMatchRoom(room, async (instance) => {
        const target = instance as unknown as RoomDependencies;
        const existing = new Set(
          (await socketAdmissionRows()).map((row) => row.operation_id),
        );
        const failure = new Error("invite-source-kept-changing");
        const read = vi
          .spyOn(target, "inviteReader")
          .mockImplementation(async () => {
            if (channel === "invalidated match")
              await target.matchSync.notify(inviteId, [inviteId]);
            throw failure;
          });
        const result =
          channel === "metadata"
            ? instance.readMetadata(inviteId)
            : instance.readMatches(inviteId, inviteId);
        await expect(result).rejects.toBe(failure);
        expect(read).toHaveBeenCalledTimes(channel === "metadata" ? 1 : 3);
        const added = (await socketAdmissionRows()).filter(
          (row) => !existing.has(row.operation_id),
        );
        expect(added).toMatchObject([
          { kind: "rpc", status: "blocked", failure_code: "operation-failed" },
        ]);
      });
    },
  );

  it.each([
    ["metadata", "invalidated"],
    ["wagers", "invalidated"],
    ["wagers", "expired"],
  ] as const)(
    "releases the %s admission after three %s reads and accepts a retry",
    async (channel, reason) => {
      const { room, inviteId } = await fixture();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const expiry = Date.now() + 300_000;
      let reads = 0;
      await runInCanonicalMatchRoom(room, (instance) => {
        const target = instance as unknown as RoomDependencies;
        const read = target.inviteReader;
        target.inviteReader = async () => {
          const value = await read();
          if (++reads <= 3) {
            if (reason === "expired")
              clock.mockReturnValue(Date.now() + INVITE_WAGERS_REFRESH_MS);
            else if (channel === "metadata") target.inviteChannels.invalidate();
            else target.inviteChannels.invalidateWagers();
          }
          return value;
        };
      });
      const before = await socketAdmissionRows();
      const response = await room.fetch(request(channel, inviteId, expiry));
      expect(reads).toBe(3);
      expect(response.status).toBe(503);
      expect(response.webSocket).toBeNull();
      await response.arrayBuffer();
      expect(await socketAdmissionRows()).toEqual(before);
      await runInCanonicalMatchRoom(room, (_instance, state) => {
        expect(state.getWebSockets()).toHaveLength(0);
      });
      const retry = await connect(room, channel, inviteId, expiry);
      expect(JSON.parse(retry.welcome)).toMatchObject({ type: "snapshot" });
    },
  );

  it.each(["metadata", "wagers", "reactions"] as const)(
    "releases the admission after a failed %s welcome and accepts a retry",
    async (channel) => {
      const { room, inviteId } = await fixture();
      const expiry = Date.now() + 300_000;
      await expectFailedSocketWelcome(room, request(channel, inviteId, expiry));
      const retry = await connect(room, channel, inviteId, expiry);
      expect(JSON.parse(retry.welcome)).toMatchObject({ type: "snapshot" });
    },
  );

  it("releases a failed welcome even if the server socket throws on close", async () => {
    const { room, inviteId } = await fixture();
    await expectFailedSocketWelcome(
      room,
      request("metadata", inviteId, Date.now() + 300_000),
      { failClose: true },
    );
  });

  it("tracks overlapping admissions independently and ignores elapsed or released deadlines", async () => {
    const { room } = await fixture();
    await runInCanonicalMatchRoom(room, (_instance, state) => {
      const sessions = new SocketSessions(state);
      const expiry = Date.now() + 2_000;
      const session = {
        authenticated: true as const,
        sid: SOCKET_TEST_SESSION_ID,
        authExpiresAtMs: expiry,
      };
      const first = sessions.trackAdmission(session);
      const second = sessions.trackAdmission(session);
      const later = sessions.trackAdmission({
        ...session,
        authExpiresAtMs: expiry + 500,
      });
      first();
      expect(sessions.nextExpiry()).toBe(expiry);
      vi.spyOn(Date, "now").mockReturnValue(expiry);
      expect(sessions.nextExpiry()).toBe(expiry + 500);
      later();
      expect(sessions.nextExpiry()).toBeNull();
      second();
    });
  });

  it("answers cold and warm heartbeats with a fresh primary read and no writes", async () => {
    const { room, inviteId } = await fixture();
    const client = await connect(
      room,
      "matches",
      inviteId,
      Date.now() + 300_000,
    );
    await runInCanonicalMatchRoom(room, async (_instance, state) => {
      const socket = state.getWebSockets()[0]!;
      const exec = vi.spyOn(state.storage.sql, "exec");
      const metrics: unknown[] = [];
      try {
        await collectD1Telemetry(
          rawEnv,
          async (measured) => {
            const target = new InviteReactions(state, measured);
            await target.webSocketMessage(socket, REACTION_HEARTBEAT_REQUEST);
            await target.webSocketMessage(socket, REACTION_HEARTBEAT_REQUEST);
          },
          { onComplete: ({ d1 }) => metrics.push(d1) },
        );
        expect(metrics).toMatchObject([
          { calls: 2, metadataResults: 2, rowsWritten: 0 },
        ]);
        expect(exec.mock.calls.map(([query]) => query)).toEqual([
          expect.stringMatching(/^SELECT .* FROM application_data_control/),
          expect.stringMatching(
            /^SELECT revision FROM match_sync_snapshots_canonical/,
          ),
          expect.stringMatching(/^SELECT .* FROM application_data_control/),
          expect.stringMatching(
            /^SELECT revision FROM match_sync_snapshots_canonical/,
          ),
        ]);
      } finally {
        exec.mockRestore();
      }
    });
    for (let i = 0; i < 2; i++) {
      expect(await client.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
      expect(JSON.parse(await client.read())).toMatchObject({
        schemaVersion: 2,
        type: "revision",
        inviteId,
        matchId: inviteId,
      });
    }
  });

  it.each(["global", "local", "epoch", "generation"])(
    "closes heartbeats on a %s control mismatch without a pong",
    async (mismatch) => {
      const { room, inviteId } = await fixture();
      const client = await connect(room, "metadata", inviteId, null);
      await runInCanonicalMatchRoom(room, async (instance, state) => {
        const socket = state.getWebSockets()[0]!;
        const db = env.PROFILE_GAMES_DB;
        if (mismatch === "global")
          await db
            .prepare(
              "UPDATE application_data_control SET phase = 'closing', migration_id = 'test'",
            )
            .run();
        else if (mismatch === "generation")
          state.storage.sql.exec(
            "UPDATE application_data_control SET generation = generation + 1",
          );
        else if (mismatch === "epoch")
          state.storage.sql.exec(
            "UPDATE application_data_control SET data_epoch = 0",
          );
        else
          state.storage.sql.exec(
            "UPDATE application_data_control SET phase = 'closed', migration_id = 'test'",
          );
        try {
          await instance.webSocketMessage(socket, REACTION_HEARTBEAT_REQUEST);
        } finally {
          if (mismatch === "global")
            await db
              .prepare(
                "UPDATE application_data_control SET phase = 'active', migration_id = NULL",
              )
              .run();
          else if (mismatch === "generation") {
            await state.storage.deleteAlarm();
            rooms.splice(rooms.indexOf(room), 1);
          } else
            state.storage.sql.exec(
              "UPDATE application_data_control SET phase = 'active', migration_id = NULL, data_epoch = 1",
            );
        }
      });
      expect(await client.closed).toBe(1012);
      expect(client.messages).toEqual([]);
    },
  );

  it("decodes once per heartbeat, expiry pass, reaction and presentation broadcast", async () => {
    const { room, inviteId } = await fixture();
    const expiry = Date.now() + 300_000;
    const client = await connect(room, "reactions", inviteId, expiry);
    await runInCanonicalMatchRoom(room, async (instance, state) => {
      const socket = state.getWebSockets()[0]!;
      const reads = vi.spyOn(socket, "deserializeAttachment");
      const sessions = new SocketSessions(state);
      expect(sessions.nextExpiry()).toBe(expiry);
      expect(reads).toHaveBeenCalledOnce();
      reads.mockClear();
      expect(await sessions.heartbeat(socket, env.PROFILE_GAMES_DB)).toBe(true);
      expect(reads).toHaveBeenCalledOnce();
      reads.mockClear();
      await instance.publish("host-login", {
        uuid: crypto.randomUUID(),
        kind: "yo",
        variation: 1,
        matchId: inviteId,
      });
      expect(reads).toHaveBeenCalledOnce();
      reads.mockClear();
      await instance.updatePresentation("host-login", inviteId, {
        operationId: crypto.randomUUID(),
        expectedRevision: 0,
        emojiId: 2,
        aura: "none",
      });
      expect(reads).toHaveBeenCalledOnce();
    });
    expect(await client.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
    expect(JSON.parse(await client.read()).type).toBe("reaction");
    expect(JSON.parse(await client.read()).type).toBe("presentation");
  });

  it("rechecks expiry immediately before sending without reading the attachment again", async () => {
    const { room, inviteId } = await fixture();
    const expiry = Date.now() + 300_000;
    const client = await connect(room, "matches", inviteId, expiry);
    await runInCanonicalMatchRoom(room, (_instance, state) => {
      const socket = state.getWebSockets()[0]!;
      const reads = vi.spyOn(socket, "deserializeAttachment");
      new SocketSessions(state).broadcast([socket], () => {
        vi.spyOn(Date, "now").mockReturnValue(expiry);
        return "expired";
      });
      expect(reads).toHaveBeenCalledOnce();
    });
    expect(await client.closed).toBe(4001);
    expect(client.messages).toEqual([]);
  });

  it("closes for maintenance and propagates other operation failures", async () => {
    const close = vi.fn();
    const handleError = closeOnMaintenance({ close });
    await Promise.reject(new ApplicationDataUnavailable()).catch(handleError);
    expect(close).toHaveBeenCalledWith(1012, "Service maintenance");
    const failure = new Error("unexpected");
    await expect(Promise.reject(failure).catch(handleError)).rejects.toBe(
      failure,
    );
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "retires v1 reactions on a shared wake while preserving current sockets and data (authenticated=%s)",
    async (authenticated) => {
      const { room, inviteId } = await fixture();
      const expiry = Date.now() + 300_000;
      const retired = await connect(
        room,
        "reactions",
        inviteId,
        authenticated ? expiry : null,
      );
      const current = await connect(
        room,
        "presentation",
        inviteId,
        authenticated ? null : expiry,
      );
      const otherChannels = await Promise.all(
        (["metadata", "wagers", "matches"] as const).map((channel) =>
          connect(room, channel, inviteId, expiry),
        ),
      );
      const reaction = {
        uuid: crypto.randomUUID(),
        kind: "yo",
        variation: 1,
        matchId: inviteId,
      };
      await room.publish("host-login", reaction);
      await retired.read();
      await current.read();
      const before = await runInCanonicalMatchRoom(room, (_instance, state) => {
        for (const socket of state.getWebSockets()) {
          const attachment = socket.deserializeAttachment();
          if (attachment.channel !== "reaction") continue;
          if (attachment.authenticated === authenticated) {
            attachment.schemaVersion = 1;
            delete attachment.channel;
          }
          socket.serializeAttachment(attachment);
        }
        return state.storage.sql
          .exec("SELECT * FROM latest_reactions_canonical ORDER BY sender_uid")
          .toArray();
      });
      await evictCanonicalMatchRoom(room);
      current.socket.send(REACTION_HEARTBEAT_REQUEST);
      expect(await current.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
      expect(await retired.closed).toBe(1008);
      for (const client of otherChannels) {
        client.socket.send(REACTION_HEARTBEAT_REQUEST);
        expect(await client.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
        expect(client.socket.readyState).toBe(WebSocket.OPEN);
      }
      expect(
        await runInCanonicalMatchRoom(room, (_instance, state) =>
          state.storage.sql
            .exec(
              "SELECT * FROM latest_reactions_canonical ORDER BY sender_uid",
            )
            .toArray(),
        ),
      ).toEqual(before);
    },
  );

  for (const channel of channels) {
    it(`${channel} preserves its protocol, stored identity and capacity tags`, async () => {
      const { room, inviteId } = await fixture();
      const protocols: Record<Channel, string> = {
        reactions: REACTION_SOCKET_PROTOCOL,
        presentation: REACTION_SOCKET_PROTOCOL,
        metadata: INVITE_METADATA_SOCKET_PROTOCOL,
        wagers: INVITE_WAGERS_SOCKET_PROTOCOL,
        matches: MATCH_SYNC_SOCKET_PROTOCOL,
      };
      for (const role of ["host", "guest", "spectator"] as const) {
        const expiry = role === "spectator" ? null : Date.now() + 300_000;
        const client = await connect(
          room,
          channel,
          inviteId,
          expiry,
          role === "spectator" ? {} : participantRoleHeaders(channel, role),
        );
        expect(client.response.headers.get("Sec-WebSocket-Protocol")).toBe(
          protocols[channel],
        );
        expect(JSON.parse(client.welcome)).toMatchObject({
          schemaVersion:
            channel === "presentation" || channel === "reactions" ? 2 : 1,
          type: "snapshot",
        });
        const authenticated = expiry !== null;
        const session = authenticated
          ? {
              authenticated: true,
              sid: SOCKET_TEST_SESSION_ID,
              authExpiresAtMs: expiry,
            }
          : { authenticated: false };
        const reaction = channel === "reactions" || channel === "presentation";
        const prefix = channel === "matches" ? "match" : channel;
        const roleTag = reaction ? `role:${role}` : `${prefix}-role:${role}`;
        expect(
          await runInCanonicalMatchRoom(room, (_instance, state) => {
            const socket = state
              .getWebSockets()
              .find((value) => state.getTags(value).includes(roleTag))!;
            return {
              attachment: socket.deserializeAttachment(),
              tags: state.getTags(socket).sort(),
            };
          }),
        ).toEqual({
          attachment: reaction
            ? {
                schemaVersion:
                  channel === "presentation" || channel === "reactions" ? 2 : 1,
                channel: "reaction",
                matchId: inviteId,
                ...session,
              }
            : {
                channel,
                schemaVersion: channel === "matches" ? 2 : 1,
                inviteId,
                ...(channel === "matches" ? { matchId: inviteId } : {}),
                role,
                actorUid: authenticated ? `${role}-login` : null,
                ...session,
              },
          tags: (reaction
            ? [
                `role:${role}`,
                ...(authenticated ? [] : ["spectator-ip:unknown"]),
              ]
            : [
                `channel:${channel}`,
                `${prefix}-role:${role}`,
                ...(authenticated ? [] : [`${prefix}-ip:unknown`]),
              ]
          ).sort(),
        });
      }
    });

    it(`${channel} admission requires a valid unexpired trusted session`, async () => {
      const { room, inviteId } = await fixture();
      const expiry = Date.now() + 300_000;
      const invalid: Record<string, string | null>[] = [
        { "X-Mons-Session-Id": null },
        { "X-Mons-Session-Id": "login-uid" },
        { "X-Mons-Session-Expires-At": null },
        { "X-Mons-Session-Expires-At": String(Date.now()) },
        { "X-Mons-Session-Expires-At": "1.5" },
        { "X-Mons-Session-Expires-At": String(Number.MAX_SAFE_INTEGER + 1) },
      ];
      for (const overrides of invalid) {
        const response = await room.fetch(
          request(channel, inviteId, expiry, overrides),
        );
        expect(response.status).toBe(401);
      }
      const client = await connect(room, channel, inviteId, expiry);
      expect(
        await runInCanonicalMatchRoom(room, (_instance, state) => {
          const attachment = state.getWebSockets()[0]!.deserializeAttachment();
          return {
            sid: attachment.sid,
            authExpiresAtMs: attachment.authExpiresAtMs,
          };
        }),
      ).toEqual({ sid: SOCKET_TEST_SESSION_ID, authExpiresAtMs: expiry });
      client.socket.send(REACTION_HEARTBEAT_REQUEST);
      expect(await client.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
    });

    it(`${channel} expires before a heartbeat after hibernation while public spectators stay connected`, async () => {
      const { room, inviteId } = await fixture();
      const expiry = Date.now() + 300_000;
      const participant = await connect(room, channel, inviteId, expiry);
      const spectator = await connect(room, channel, inviteId, null);
      await evictCanonicalMatchRoom(room);
      vi.spyOn(Date, "now").mockReturnValue(expiry);
      participant.socket.send(REACTION_HEARTBEAT_REQUEST);
      expect(await participant.closed).toBe(4001);
      expect(participant.messages).toEqual([]);
      spectator.socket.send(REACTION_HEARTBEAT_REQUEST);
      expect(await spectator.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
    });

    it(`${channel} rejects legacy authenticated attachments on hibernation resume`, async () => {
      const { room, inviteId } = await fixture();
      const participant = await connect(
        room,
        channel,
        inviteId,
        Date.now() + 300_000,
      );
      const spectator = await connect(room, channel, inviteId, null);
      await runInCanonicalMatchRoom(room, (_instance, state) => {
        for (const socket of state.getWebSockets()) {
          const attachment = socket.deserializeAttachment();
          if (!attachment.authenticated) continue;
          delete attachment.sid;
          delete attachment.authExpiresAtMs;
          if (!attachment.channel) delete attachment.authenticated;
          socket.serializeAttachment(attachment);
        }
      });
      await evictCanonicalMatchRoom(room);
      spectator.socket.send(REACTION_HEARTBEAT_REQUEST);
      expect(await spectator.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
      expect(await participant.closed).toBe(1008);
      expect(participant.messages).toEqual([]);
    });

    it.each(["host", "guest"] as const)(
      `${channel} rejects a legacy %s attachment despite its persisted tag after hibernation`,
      async (role) => {
        const { room, inviteId } = await fixture();
        const participant = await connect(
          room,
          channel,
          inviteId,
          Date.now() + 300_000,
          participantRoleHeaders(channel, role),
        );
        const spectator = await connect(room, channel, inviteId, null);
        const reaction = channel === "reactions" || channel === "presentation";
        const prefix = channel === "matches" ? "match" : channel;
        const roleTag = reaction ? `role:${role}` : `${prefix}-role:${role}`;
        await runInCanonicalMatchRoom(room, (_instance, state) => {
          const socket = state.getWebSockets(roleTag)[0]!;
          const attachment = socket.deserializeAttachment();
          delete attachment.authenticated;
          delete attachment.sid;
          delete attachment.authExpiresAtMs;
          if (reaction) delete attachment.channel;
          socket.serializeAttachment(attachment);
        });
        await evictCanonicalMatchRoom(room);
        spectator.socket.send(REACTION_HEARTBEAT_REQUEST);
        expect(await spectator.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
        expect(await participant.closed).toBe(1008);
        expect(participant.messages).toEqual([]);
      },
    );
  }

  it.each([null, "mons-reactions-v1", "another-protocol"])(
    "rejects obsolete or missing reaction protocol %s",
    async (protocol) => {
      const { room, inviteId } = await fixture();
      const response = await room.fetch(
        request("reactions", inviteId, null, {
          "Sec-WebSocket-Protocol": protocol,
        }),
      );
      expect(response.status).toBe(400);
    },
  );

  for (const channel of ["metadata", "wagers", "matches"] as const) {
    it(`${channel} validates targets and admission before session or source reads`, async () => {
      const { room, inviteId } = await fixture();
      const expiry = Date.now() + 300_000;
      const name =
        channel === "metadata"
          ? "Metadata"
          : channel === "wagers"
            ? "Wagers"
            : "Match";
      const invalid: Record<string, string | null>[] = [
        { "Sec-WebSocket-Protocol": null },
        { "Sec-WebSocket-Protocol": "another-protocol" },
        { [`X-Mons-${name}-Role`]: "watch" },
        { [`X-Mons-${name}-Actor`]: null },
        { [`X-Mons-${name}-Actor`]: "%2F" },
        { [`X-Mons-${name}-Role`]: "spectator" },
        { [`X-Mons-${name}-IP`]: "a".repeat(65) },
        { [`X-Mons-${name}-Revision`]: null },
        { [`X-Mons-${name}-Revision`]: "0" },
        { [`X-Mons-${name}-Revision`]: "01" },
        { [`X-Mons-${name}-Revision`]: String(Number.MAX_SAFE_INTEGER + 1) },
        { [`X-Mons-${name}-Protected`]: "true" },
        { [`X-Mons-${name}-Authenticated`]: "true" },
      ];
      const result = await runInCanonicalMatchRoom(
        room,
        async (instance, state) => {
          let sourceReads = 0;
          const mutable = instance as unknown as {
            inviteReader: () => Promise<unknown>;
          };
          mutable.inviteReader = async () => {
            sourceReads++;
            throw new Error("admission-read-source");
          };
          const responses: { status: number; message: string }[] = [];
          for (const overrides of [
            { [`X-Mons-${name}-Invite`]: "%" },
            { [`X-Mons-${name}-Actor`]: "%" },
            ...invalid,
            {},
          ]) {
            const response = await instance.fetch(
              request(channel, inviteId, expiry, {
                "X-Mons-Session-Id": null,
                ...overrides,
              }),
            );
            responses.push({
              status: response.status,
              message: await response.text(),
            });
          }
          return {
            responses,
            sourceReads,
            sockets: state.getWebSockets().length,
          };
        },
      );
      const targetMessage =
        channel === "matches"
          ? "Invalid match target"
          : `Invalid ${channel} invite`;
      const admissionMessage =
        channel === "matches"
          ? "Invalid match admission"
          : `Invalid ${channel} admission`;
      expect(result).toEqual({
        responses: [
          { status: 400, message: targetMessage },
          { status: 400, message: targetMessage },
          ...invalid.map(() => ({ status: 400, message: admissionMessage })),
          { status: 401, message: "Session expired" },
        ],
        sourceReads: 0,
        sockets: 0,
      });
    });

    it.each([
      "expired",
      "expired-and-denied",
      "stale-revision",
      "changed-private-gate",
    ] as const)(
      `${channel} preserves final admission precedence for %s`,
      async (failure) => {
        const { room, inviteId } = await fixture();
        const expiry = Date.now() + 300_000;
        const clock = vi.spyOn(Date, "now");
        const name =
          channel === "metadata"
            ? "Metadata"
            : channel === "wagers"
              ? "Wagers"
              : "Match";
        const result = await runInCanonicalMatchRoom(
          room,
          async (instance, state) => {
            const mutable = instance as unknown as {
              inviteReader: () => Promise<unknown>;
            };
            mutable.inviteReader = async () => {
              clock.mockReturnValue(expiry);
              return inviteDocumentFixture({
                hostId: "host-login",
                guestId: "guest-login",
                hostColor: "white",
                ...(failure === "changed-private-gate"
                  ? { password: "private" }
                  : {}),
              });
            };
            const response = await instance.fetch(
              request(channel, inviteId, expiry, {
                ...(failure !== "expired"
                  ? { [`X-Mons-${name}-Actor`]: "another-login" }
                  : {}),
                ...(failure === "stale-revision"
                  ? { [`X-Mons-${name}-Revision`]: "2" }
                  : {}),
              }),
            );
            return {
              status: response.status,
              message: await response.text(),
              retryAfter: response.headers.get("Retry-After"),
              sockets: state.getWebSockets().length,
            };
          },
        );
        const changed =
          failure === "stale-revision" || failure === "changed-private-gate";
        const denied =
          failure === "expired-and-denied" && channel !== "matches";
        expect(result).toEqual({
          status: changed ? 409 : denied ? 403 : 401,
          message: changed
            ? channel === "matches"
              ? "Match admission changed"
              : `Invite ${channel} changed`
            : denied
              ? "Invite access denied"
              : "Session expired",
          retryAfter: null,
          sockets: 0,
        });
      },
    );

    it(`${channel} rechecks capacity after the source read before accepting a socket`, async () => {
      const { room, inviteId } = await fixture();
      const expiry = Date.now() + 300_000;
      const result = await runInCanonicalMatchRoom(
        room,
        async (instance, state) => {
          const mutable = instance as unknown as {
            inviteReader: () => Promise<unknown>;
            matchSync: { dependencies: { capacityFull: () => boolean } };
            inviteChannels: { dependencies: { capacityFull: () => boolean } };
          };
          let full = false;
          const capacity = vi
            .spyOn(
              channel === "matches"
                ? mutable.matchSync.dependencies
                : mutable.inviteChannels.dependencies,
              "capacityFull",
            )
            .mockImplementation(() => full);
          mutable.inviteReader = async () => {
            full = true;
            return inviteDocumentFixture({
              hostId: "host-login",
              guestId: "guest-login",
              hostColor: "white",
            });
          };
          try {
            const response = await instance.fetch(
              request(channel, inviteId, expiry),
            );
            return {
              status: response.status,
              message: await response.text(),
              retryAfter: response.headers.get("Retry-After"),
              capacityChecks: capacity.mock.calls.length,
              sockets: state.getWebSockets().length,
            };
          } finally {
            capacity.mockRestore();
          }
        },
      );
      const name =
        channel === "matches"
          ? "Match"
          : channel === "metadata"
            ? "Metadata"
            : "Wagers";
      expect(result).toEqual({
        status: 429,
        message: `${name} room is full`,
        retryAfter: "60",
        capacityChecks: 2,
        sockets: 0,
      });
    });
  }

  it("the shared alarm closes idle reaction sessions at their own deadlines", async () => {
    const { room, inviteId } = await fixture();
    const expiry = Date.now() + 300_000;
    const first = await connect(room, "reactions", inviteId, expiry);
    const second = await connect(
      room,
      "presentation",
      inviteId,
      expiry + 1_000,
    );
    const spectator = await connect(room, "reactions", inviteId, null);
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBe(expiry);
    vi.spyOn(Date, "now").mockReturnValue(expiry);
    expect(await runCanonicalMatchAlarm(room)).toBe(true);
    expect(await first.closed).toBe(4001);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBe(expiry + 1_000);
    vi.spyOn(Date, "now").mockReturnValue(expiry + 1_000);
    expect(await runCanonicalMatchAlarm(room)).toBe(true);
    expect(await second.closed).toBe(4001);
    spectator.socket.send(REACTION_HEARTBEAT_REQUEST);
    expect(await spectator.read()).toBe(REACTION_HEARTBEAT_RESPONSE);
  });

  it("expires a match session before its five-second repair deadline", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { room, inviteId } = await fixture();
    const participant = await connect(room, "matches", inviteId, now + 2_000);
    expect(
      await runInCanonicalMatchRoom(room, (_instance, state) =>
        state.storage.getAlarm(),
      ),
    ).toBe(now + 2_000);
    clock.mockReturnValue(now + 2_000);
    expect(await runCanonicalMatchAlarm(room)).toBe(true);
    expect(await participant.closed).toBe(4001);
    expect(participant.messages).toEqual([]);
  });

  it("expired participants receive no reaction or presentation broadcasts", async () => {
    const { room, inviteId } = await fixture();
    const expiry = Date.now() + 300_000;
    const reaction = await connect(room, "reactions", inviteId, expiry);
    const presentation = await connect(room, "presentation", inviteId, expiry);
    const spectator = await connect(room, "presentation", inviteId, null);
    vi.spyOn(Date, "now").mockReturnValue(expiry);
    await room.publish("host-login", {
      uuid: crypto.randomUUID(),
      kind: "yo",
      variation: 1,
      matchId: inviteId,
    });
    expect(await reaction.closed).toBe(4001);
    expect(await presentation.closed).toBe(4001);
    expect(JSON.parse(await spectator.read()).type).toBe("reaction");
    await room.updatePresentation("host-login", inviteId, {
      operationId: crypto.randomUUID(),
      expectedRevision: 0,
      emojiId: 2,
      aura: "none",
    });
    expect(JSON.parse(await spectator.read()).type).toBe("presentation");
    expect(reaction.messages).toEqual([]);
    expect(presentation.messages).toEqual([]);
  });
});
