import assert from "node:assert/strict";
import test from "node:test";
import { createSocketCapacityCheck } from "../src/socketCapacity.ts";
import { SocketSessions } from "../src/socketSession.ts";
import {
  admissionSocketTags,
  channelSocketTag,
  gameSocketTags,
  roleSocketTag,
} from "../src/socketTags.ts";
import { SOCKET_TEST_SESSION_ID } from "./socketTestSession.ts";

const game = {
  channel: "game",
  schemaVersion: 2,
  inviteId: "invite",
  matchId: "invite",
  hostId: "host-login",
  guestId: "guest-login",
  role: "spectator",
  actorUid: null,
  loginUid: null,
  authenticated: false,
};
const host = {
  ...game,
  authenticated: true,
  sid: SOCKET_TEST_SESSION_ID,
  authExpiresAtMs: Number.MAX_SAFE_INTEGER,
  role: "host",
  loginUid: game.hostId,
  actorUid: game.hostId,
};
const reaction = {
  channel: "reaction",
  schemaVersion: 2,
  matchId: game.matchId,
  authenticated: false,
};

function room(requireV2 = false) {
  const tags = new Map<WebSocket, string[]>();
  const lookups: (string | undefined)[] = [];
  const reads: number[] = [];
  const closed: number[] = [];
  const ctx = {
    getWebSockets(tag?: string) {
      lookups.push(tag);
      return [...tags.keys()].filter(
        (socket) => tag === undefined || tags.get(socket)!.includes(tag),
      );
    },
    getTags(socket: WebSocket) {
      return tags.get(socket)!;
    },
  } as DurableObjectState;
  const sessions = new SocketSessions(ctx, requireV2);
  const full = createSocketCapacityCheck(ctx, sessions);
  const add = (value: unknown, socketTags: string[]) => {
    const index = reads.length;
    reads.push(0);
    tags.set(
      {
        readyState: WebSocket.OPEN,
        deserializeAttachment() {
          reads[index] = reads[index]! + 1;
          return value;
        },
        close(code: number) {
          closed.push(code);
        },
      } as WebSocket,
      socketTags,
    );
  };
  return { add, full, lookups, reads, closed };
}

test("channel limits reserve participant slots and reject the first excess admission", () => {
  const { add, full } = room();
  const spectator = (ip: string) => add(game, gameSocketTags("spectator", ip));
  for (let i = 0; i < 7; i++) spectator("ip");
  for (let i = 0; i < 240; i++) spectator(String(i));
  for (const role of ["host", "guest", "spectator"] as const)
    assert.equal(full("matches", role, "ip"), false);

  spectator("ip");
  assert.equal(full("matches", "spectator", "other"), true);
  for (const role of ["host", "guest"] as const) {
    const participant =
      role === "host"
        ? host
        : { ...host, role, actorUid: game.guestId, loginUid: game.guestId };
    for (let i = 0; i < 4; i++) {
      assert.equal(full("matches", role, "ip"), false);
      add(participant, gameSocketTags(role, "ip"));
    }
    assert.equal(full("matches", role, "ip"), true);
  }
});

test("the per-IP limit applies only to spectators", () => {
  const { add, full } = room();
  for (let i = 0; i < 8; i++) add(game, gameSocketTags("spectator", "ip"));
  assert.equal(full("matches", "spectator", "ip"), true);
  assert.equal(full("matches", "spectator", "other"), false);
  assert.equal(full("matches", "host", "ip"), false);
  assert.equal(full("matches", "guest", "ip"), false);
});

test("the channel limit applies even when existing sockets lack role tags", () => {
  const { add, full } = room();
  const tags = [channelSocketTag("matches")];
  for (let i = 0; i < 255; i++) add(null, tags);
  for (const role of ["host", "guest", "spectator"] as const)
    assert.equal(full("matches", role, "ip"), false);
  add(null, tags);
  for (const role of ["host", "guest", "spectator"] as const)
    assert.equal(full("matches", role, "ip"), true);
});

test("game capacity reads each attachment and tag once per check and sees later arrivals", () => {
  const { add, full, lookups, reads } = room();
  add(game, gameSocketTags("spectator", "ip"));
  add(reaction, admissionSocketTags("reaction", "spectator", "ip"));
  add(null, gameSocketTags("spectator", "ip"));
  assert.equal(full("game", "host", "ip"), false);
  assert.deepEqual(reads, [1, 1, 1]);
  assert.equal(lookups.filter((tag) => tag === undefined).length, 1);
  assert.equal(new Set(lookups).size, lookups.length);
  assert(!lookups.includes(roleSocketTag("metadata", "spectator")));
  for (let i = 0; i < 4; i++) add(host, gameSocketTags("host", "ip"));
  assert.equal(full("game", "host", "ip"), true);
  assert.equal(full("game", "guest", "ip"), false);
  assert.deepEqual(reads, [2, 2, 2, 1, 1, 1, 1]);
});

test("reaction spectator capacity includes game spectators without a reaction role tag", () => {
  const { add, full } = room();
  for (let i = 0; i < 247; i++)
    add(reaction, admissionSocketTags("reaction", "spectator", String(i)));
  add(host, gameSocketTags("host", "ip"));
  assert.equal(full("game", "spectator", "ip"), false);
  add(game, gameSocketTags("spectator", "other"));
  assert.equal(full("reaction", "spectator", "ip"), true);
  assert.equal(full("game", "spectator", "ip"), true);
  assert.equal(full("matches", "spectator", "ip"), false);
  assert.equal(full("game", "guest", "ip"), false);
});

const { loginUid: _loginUid, ...legacy } = game;
for (const [kind, value, code] of [
  ["expired", { ...host, authExpiresAtMs: 1 }, 4001],
  ["legacy", { ...legacy, schemaVersion: 1 }, 1012],
] as const) {
  test(`${kind} game sockets count toward reaction capacity while invite sessions are checked`, () => {
    const { add, full, reads, closed } = room(true);
    add(value, gameSocketTags(kind === "expired" ? "host" : "spectator", "ip"));
    for (let i = 0; i < 255; i++)
      add(reaction, admissionSocketTags("reaction", "spectator", String(i)));
    assert.equal(full("reaction", "guest", "ip"), true);
    assert.deepEqual(closed, []);
    assert.equal(full("game", "guest", "ip"), true);
    assert.deepEqual(closed, [code]);
    assert(reads.every((count) => count === 2));
  });
}

test("room spectator reserve counts one game participant across all four channels", () => {
  const { add, full, lookups } = room();
  for (let i = 0; i < 479; i++) {
    const channel = i % 2 ? "metadata" : "wagers";
    add(
      {
        channel,
        schemaVersion: 1,
        inviteId: game.inviteId,
        role: "spectator",
        actorUid: null,
        authenticated: false,
      },
      admissionSocketTags(channel, "spectator", String(i)),
    );
  }
  add(host, gameSocketTags("host", "ip"));
  assert.equal(full("game", "spectator", "ip"), false);
  assert.equal(new Set(lookups).size, lookups.length);
  add(reaction, admissionSocketTags("reaction", "spectator", "other"));
  assert.equal(full("game", "spectator", "ip"), true);
  assert.equal(full("game", "guest", "ip"), false);
});
