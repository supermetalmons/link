import { classic } from "./roundFixture.ts";
import {
  GAME_SOCKET_PROTOCOL,
  type ORDERED_GAME_SOCKET_PROTOCOL,
  type GameSocketMessage,
} from "@mons/shared/game-socket";
import { REACTION_HEARTBEAT_RESPONSE } from "@mons/shared/reactions";
import { env as rawEnv } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT } from "../src/socketCapacity.ts";
import type { InviteReactions } from "../src/inviteReactions.ts";
import {
  buildMatchPresentationRegistrationStatements,
  prepareCreatedMatchPresentations,
} from "../src/matchPresentationRegistry.ts";
import { getMatchStateRpc } from "../src/matchStateRpc.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import {
  matchDocumentFixture,
  unwrapMatchStateWireFixture,
} from "../test/matchRecordFixture.ts";
import { socketTestSessionHeaders } from "../test/socketTestSession.ts";
import {
  canonicalMatchEnvironment,
  runInCanonicalMatchRoom,
} from "./canonicalMatchTestFixture.ts";
import { activateDurableMatchPresentationTestState } from "./matchPresentationTestFixture.ts";

const env = canonicalMatchEnvironment(rawEnv);
const rooms: DurableObjectStub<InviteReactions>[] = [];
const sockets: WebSocket[] = [];

export async function gameSocketFixture({
  guestId = "guest-login",
  fen = classic.initial,
} = {}) {
  const inviteId = `game-${crypto.randomUUID()}`;
  const matchId = inviteId;
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  rooms.push(room);
  const db = env.PROFILE_GAMES_DB;
  const invite = inviteDocumentFixture({
    hostId: "host-login",
    guestId,
  });
  await activateDurableMatchPresentationTestState(db);
  await db.batch([
    db.prepare(
      "UPDATE automatch_runtime_control SET backend = 'd1', state = 'active' WHERE singleton = 1",
    ),
    db.prepare(
      "UPDATE invite_source_control SET backend = 'd1', state = 'active', epoch = 1, verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1",
    ),
    db
      .prepare(
        "INSERT INTO invite_sources_canonical (invite_id, source_json, revision, updated_at_ms) VALUES (?, ?, 1, 1)",
      )
      .bind(inviteId, JSON.stringify(invite)),
  ]);
  const rpc = getMatchStateRpc(env, inviteId);
  const players = [
    {
      playerId: invite.hostId,
      color: "white",
      emojiId: 1,
      marker: "host-created",
    },
    { playerId: guestId, color: "black", emojiId: 2, marker: "guest-created" },
  ] as const;
  unwrapMatchStateWireFixture(
    await rpc.createCanonicalMatch({
      inviteId,
      epoch: 2,
      records: players.map(({ playerId, color, marker, emojiId }) => ({
        playerId,
        matchId,
        marker,
        value: matchDocumentFixture({
          version: 2,
          color,
          emojiId,
          aura: "none",
          gameVariant: "Classic",
          fen,
          status: "",
          flatMovesString: "",
          timer: "",
        }),
      })),
    }),
  );
  const registrations = await prepareCreatedMatchPresentations(
    env,
    players.map(({ playerId, emojiId }) => ({
      inviteId,
      matchId,
      actorUid: playerId,
      emojiId,
      aura: "none",
      sourceId: "test-creation",
    })),
  );
  await db.batch(
    buildMatchPresentationRegistrationStatements(db, registrations, 1),
  );
  return { env, room, invite, inviteId, matchId, rpc };
}

export async function enableLegacyMatchSockets(
  room: DurableObjectStub<InviteReactions>,
) {
  await runInCanonicalMatchRoom(room, (instance) => {
    const { socketSessions } = instance as unknown as {
      socketSessions: { requireV2: boolean };
    };
    socketSessions.requireV2 = false;
  });
}

export function gameRoomRequest(
  { inviteId, matchId, invite }: Awaited<ReturnType<typeof gameSocketFixture>>,
  overrides: Record<string, string | null> = {},
) {
  const headers = new Headers({
    Upgrade: "websocket",
    "Sec-WebSocket-Protocol": GAME_SOCKET_PROTOCOL,
    "X-Mons-Game-Invite": encodeURIComponent(inviteId),
    "X-Mons-Game-Match": encodeURIComponent(matchId),
    "X-Mons-Game-Host": encodeURIComponent(invite.hostId),
    "X-Mons-Game-Guest": encodeURIComponent(invite.guestId!),
    "X-Mons-Game-Role": "host",
    "X-Mons-Game-Actor": encodeURIComponent(invite.hostId),
    "X-Mons-Game-Login": encodeURIComponent(invite.hostId),
    "X-Mons-Game-IP": "192.0.2.1",
    "X-Mons-Game-Authenticated": "1",
    ...socketTestSessionHeaders(),
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return new Request("https://room.internal/game/socket", { headers });
}

export async function expectFailedHostWelcomes(
  room: DurableObjectStub<InviteReactions>,
  request: () => Request,
  message: string,
  interrupt: (socket: WebSocket) => void,
) {
  const limit = MAX_INVITE_REACTION_SOCKETS_PER_PARTICIPANT;
  await runInCanonicalMatchRoom(room, (_instance, state) => {
    const register = state.acceptWebSocket.bind(state);
    const upgrade = vi.spyOn(state, "acceptWebSocket");
    for (let i = 0; i < limit; i++) {
      upgrade.mockImplementationOnce((socket, tags) => {
        register(socket, tags);
        interrupt(socket);
      });
    }
  });
  for (let i = 0; i < limit; i++) {
    const response = await room.fetch(request());
    expect(response.status).toBe(503);
    expect(response.webSocket).toBeNull();
    expect(await response.text()).toBe(message);
  }
  await runInCanonicalMatchRoom(room, (_instance, state) => {
    expect(state.getWebSockets()).toHaveLength(0);
  });
}

export function acceptRoomSocket(
  response: Response,
  onMessage: (raw: string) => void,
) {
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.addEventListener("message", ({ data }) => {
    onMessage(String(data));
  });
  socket.accept();
  sockets.push(socket);
  return socket;
}

export function acceptGameSocket(
  response: Response,
  protocol:
    | typeof GAME_SOCKET_PROTOCOL
    | typeof ORDERED_GAME_SOCKET_PROTOCOL = GAME_SOCKET_PROTOCOL,
) {
  expect(response.headers.get("Sec-WebSocket-Protocol")).toBe(protocol);
  const raw: string[] = [];
  const frames: GameSocketMessage[] = [];
  const socket = acceptRoomSocket(response, (message) => {
    raw.push(message);
    if (message !== REACTION_HEARTBEAT_RESPONSE)
      frames.push(JSON.parse(message));
  });
  return { socket, frames, raw };
}

export async function closeGameSockets() {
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
  await Promise.all(
    rooms
      .splice(0)
      .map((room) =>
        runInCanonicalMatchRoom(room, (_instance, state) =>
          state.storage.deleteAlarm(),
        ),
      ),
  );
}
