const assert = require("node:assert/strict");
const test = require("node:test");
const {
  GAME_SOCKET_PROTOCOL,
  GAME_SOCKET_MAX_MESSAGE_BYTES,
  GameSocketHandshake,
  isGameSocketMessage,
} = require("../runtime/shared/game-socket");
const {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
} = require("../runtime/shared/match-sync");
const {
  INVITE_METADATA_MAX_MESSAGE_BYTES,
} = require("../runtime/shared/invite-metadata");
const {
  INVITE_WAGERS_MAX_MESSAGE_BYTES,
  isInviteWagersMessage,
} = require("../runtime/shared/invite-wagers");
const {
  PRESENTATION_MAX_MESSAGE_BYTES,
} = require("../runtime/shared/match-presentation");

const snapshot = { schemaVersion: 1, type: "snapshot" };
const invite = { inviteId: "invite", revision: 1 };
const channels = {
  matches: {
    limit: MATCH_SYNC_MAX_MESSAGE_BYTES,
    message: {
      ...snapshot,
      snapshot: {
        ...invite,
        matchId: "invite",
        hostPlayerId: "host",
        guestPlayerId: "guest",
        hostMatch: null,
        guestMatch: null,
      },
    },
  },
  metadata: {
    limit: INVITE_METADATA_MAX_MESSAGE_BYTES,
    message: {
      ...snapshot,
      snapshot: {
        ...invite,
        hostId: "host",
        guestId: "guest",
        hostColor: "white",
        hostRematches: { state: "open", indices: [] },
        guestRematches: { state: "open", indices: [] },
        automatchStateHint: null,
        eventId: null,
        eventOwned: false,
      },
    },
  },
  wagers: {
    limit: INVITE_WAGERS_MAX_MESSAGE_BYTES,
    message: { ...snapshot, snapshot: { ...invite, wagers: {} } },
  },
  reaction: {
    limit: PRESENTATION_MAX_MESSAGE_BYTES,
    message: {
      schemaVersion: 2,
      type: "snapshot",
      reactions: {},
      presentation: { matchId: "invite", players: {} },
    },
  },
};

test("game sockets accept only the versioned message for each channel", () => {
  assert.equal(GAME_SOCKET_PROTOCOL, "mons-game-v2");
  for (const channel of Object.keys(channels)) {
    for (const [key, { message }] of Object.entries(channels))
      assert.equal(isGameSocketMessage({ channel, message }), channel === key);
  }
  for (const message of [
    {
      schemaVersion: 2,
      type: "reaction",
      senderUid: "host",
      reaction: {
        uuid: "12345678-1234-4123-8123-123456789012",
        kind: "yo",
        variation: 1,
        matchId: "invite",
      },
    },
    {
      schemaVersion: 2,
      type: "presentation",
      presentation: {
        matchId: "invite",
        actorUid: "host",
        revision: 1,
        emojiId: 1,
        aura: "none",
      },
    },
  ])
    assert.equal(isGameSocketMessage({ channel: "reaction", message }), true);
});

test("game sockets reject unwrapped messages, heartbeats and unsupported fields", () => {
  const { message } = channels.matches;
  const frame = { channel: "matches", message };
  for (const value of [
    null,
    [],
    "ping",
    "pong",
    message,
    { channel: "matches" },
    { message },
    { ...frame, channel: "unknown" },
    { ...frame, channel: "toString" },
    { ...frame, schemaVersion: 1 },
    { ...frame, message: { ...message, schemaVersion: 2 } },
    { ...frame, message: { ...message, viewer: {} } },
  ])
    assert.equal(isGameSocketMessage(value), false);
});

test("match updates require all four welcomes and the admitted match", () => {
  const revision = {
    type: "revision",
    schemaVersion: 2,
    inviteId: "invite",
    matchId: "invite",
    revision: 2,
  };
  const delta = {
    ...revision,
    type: "delta",
    baseRevision: 1,
    host: { playerId: "host", from: 0, append: "x", fen: "after" },
    guest: null,
  };
  const handshake = new GameSocketHandshake("invite", "invite");
  const accept = (/** @type {unknown} */ frame) => {
    assert.ok(isGameSocketMessage(frame));
    return handshake.accept(frame);
  };
  for (const [channel, { message }] of Object.entries(channels))
    if (channel !== "reaction") assert.ok(accept({ channel, message }));
  for (const message of [revision, delta])
    assert.equal(accept({ channel: "matches", message }), false);
  const player = {
    actorUid: "host",
    matchId: "invite",
    revision: 0,
    emojiId: 1,
    aura: "none",
  };
  assert.ok(
    accept({
      channel: "reaction",
      message: {
        ...channels.reaction.message,
        presentation: { matchId: "invite", players: { host: player } },
      },
    }),
  );
  for (const message of [revision, delta]) {
    assert.ok(accept({ channel: "matches", message }));
    assert.equal(
      accept({
        channel: "matches",
        message: { ...message, matchId: "invite1" },
      }),
      false,
    );
  }
});

test("initial appearance coverage is independent of the four frames' arrival order", () => {
  const matchId = "invite1";
  const rematches = { state: "open", indices: [1] };
  const players = Object.fromEntries(
    ["host", "guest"].map((actorUid) => [
      actorUid,
      { matchId, actorUid, revision: 0, emojiId: 1, aura: "none" },
    ]),
  );
  for (const complete of [true, false]) {
    const frames = [
      {
        channel: "metadata",
        message: {
          ...snapshot,
          snapshot: {
            ...channels.metadata.message.snapshot,
            hostRematches: rematches,
            guestRematches: rematches,
          },
        },
      },
      {
        channel: "matches",
        message: {
          ...snapshot,
          snapshot: {
            ...channels.matches.message.snapshot,
            matchId,
          },
        },
      },
      {
        channel: "reaction",
        message: {
          ...channels.reaction.message,
          presentation: {
            matchId,
            players: complete ? players : { host: players.host },
          },
        },
      },
    ];
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]) {
      const ordered = order.map((index) => frames[index]);
      for (const slot of [0, 1, 2, 3]) {
        const sequence = [
          ...ordered.slice(0, slot),
          { channel: "wagers", message: channels.wagers.message },
          ...ordered.slice(slot),
        ];
        const handshake = new GameSocketHandshake(invite.inviteId, matchId);
        let delivered = 0;
        const accepted = sequence.every((frame) => {
          assert.ok(isGameSocketMessage(frame));
          const valid = handshake.accept(frame);
          if (handshake.takeReactionSnapshot()) {
            assert.ok(handshake.needsReplay("metadata"));
            assert.ok(handshake.needsReplay("matches"));
            delivered++;
          }
          return valid;
        });
        assert.equal(accepted, complete);
        assert.equal(handshake.complete, complete);
        assert.equal(delivered, complete ? 1 : 0);
      }
    }
  }
});

test("wire byte limits account for exactly one compact envelope per channel", () => {
  let largest = 0;
  for (const [channel, { message, limit }] of Object.entries(channels)) {
    const frame = { channel, message };
    const overhead =
      Buffer.byteLength(JSON.stringify(frame)) -
      Buffer.byteLength(JSON.stringify(message));
    const maxBytes = limit + overhead;
    largest = Math.max(largest, maxBytes);
    assert.equal(isGameSocketMessage(frame, maxBytes), true);
    for (const size of [maxBytes + 1, 0, -1, 1.5, NaN, Infinity])
      assert.equal(isGameSocketMessage(frame, size), false);
  }
  assert.equal(GAME_SOCKET_MAX_MESSAGE_BYTES, largest);
});

test("game sockets enforce UTF-8 limits without a supplied wire length", () => {
  const wager = {
    schemaVersion: 1,
    state: "proposed",
    proposals: {},
    proposedBy: {},
    agreed: null,
    resolved: null,
    blocked: null,
  };
  const wagers = Object.fromEntries(
    Array.from({ length: 1250 }, (_, index) => [
      index + "👾".repeat(190),
      wager,
    ]),
  );
  const message = { ...snapshot, snapshot: { ...invite, wagers } };
  assert.equal(isInviteWagersMessage(message), true);
  assert.ok(JSON.stringify(message).length < INVITE_WAGERS_MAX_MESSAGE_BYTES);
  assert.ok(
    Buffer.byteLength(JSON.stringify(message)) >
      INVITE_WAGERS_MAX_MESSAGE_BYTES,
  );
  assert.equal(isGameSocketMessage({ channel: "wagers", message }), false);
});
