const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const { EventEmitter }: typeof import("node:events") = require("node:events");
const test: typeof import("node:test") = require("node:test");
const {
  GAME_SOCKET_PROTOCOL,
  GAME_SOCKET_MAX_MESSAGE_BYTES,
  isGameSocketMessage,
}: typeof import("@mons/shared/game-socket") = require("@mons/shared/game-socket");
type Options = {
  baseUrl: string;
  inviteId: string;
  matchId: string;
  live?: boolean;
};
const { parseArgs, smokeReactions } =
  require("./smoke-cloudflare-reactions.ts") as {
    parseArgs: (argv: string[]) => Options;
    smokeReactions: (
      options: Options,
      dependencies: {
        connect: (
          url: string,
          options: import("ws").ClientOptions,
          protocol: string[],
        ) => import("ws").WebSocket;
        log: (message: string) => void;
        setTimeout: typeof setTimeout;
        clearTimeout: typeof clearTimeout;
      },
    ) => Promise<void>;
  };

const OPTIONS = {
  baseUrl: "https://api.mons.link",
  inviteId: "invite1",
  matchId: "invite1",
};
const REACTION = {
  uuid: "12345678-1234-4000-8000-123456789012",
  kind: "yo",
  variation: 1,
  matchId: "invite1",
};
const SNAPSHOT = {
  schemaVersion: 2,
  type: "snapshot",
  reactions: { host: REACTION },
  presentation: { matchId: "invite1", players: {} },
};

class FakeSocket extends EventEmitter {
  protocol = "";
  sent: string[] = [];
  terminated = 0;
  respond = true;
  revisionHint: unknown;
  sendError: Error | undefined;

  send(message: string, callback: (error?: Error) => void): void {
    this.sent.push(message);
    callback(this.sendError);
    if (this.respond && !this.sendError) {
      queueMicrotask(() => {
        this.emit("message", Buffer.from("pong"), false);
        if (this.revisionHint)
          this.emit(
            "message",
            Buffer.from(JSON.stringify(this.revisionHint)),
            false,
          );
      });
    }
  }

  terminate(): void {
    this.terminated += 1;
    this.emit("error", new Error("ignored after termination"));
  }
}

function harness(
  opened: (socket: FakeSocket) => void = (socket) => {
    socket.emit("message", Buffer.from(JSON.stringify(SNAPSHOT)), false);
  },
) {
  const sockets: FakeSocket[] = [];
  const requests: {
    url: string;
    options: import("ws").ClientOptions;
    protocol: string[];
  }[] = [];
  const logs: string[] = [];
  const timers = new Map<NodeJS.Timeout, () => void>();
  const dependencies = {
    connect: (
      url: string,
      options: import("ws").ClientOptions,
      protocol: string[],
    ) => {
      requests.push({ url, options, protocol });
      const socket = new FakeSocket();
      socket.protocol = protocol[0] || "";
      sockets.push(socket);
      queueMicrotask(() => opened(socket));
      return socket as unknown as import("ws").WebSocket;
    },
    log: (message: string) => logs.push(message),
    setTimeout: ((callback: () => void, milliseconds: number) => {
      assert.equal(milliseconds, 10_000);
      const timer = {} as NodeJS.Timeout;
      timers.set(timer, callback);
      return timer;
    }) as typeof setTimeout,
    clearTimeout: ((timer: NodeJS.Timeout) => {
      timers.delete(timer);
    }) as typeof clearTimeout,
  };
  return { dependencies, sockets, requests, logs, timers };
}

test("requires an explicit paired invite and match and limits smoke targets", () => {
  assert.throws(
    () =>
      parseArgs([
        "--base-url",
        OPTIONS.baseUrl,
        "--invite-id",
        OPTIONS.inviteId,
      ]),
    /Usage:/,
  );
  assert.deepEqual(
    parseArgs([
      "--base-url",
      "https://api.mons.link/",
      "--invite-id",
      "invite1",
      "--match-id",
      "invite1",
    ]),
    OPTIONS,
  );
  assert.equal(
    parseArgs([
      "--invite-id",
      "invite1",
      "--base-url",
      "https://abcd1234-mons-link-api.lil-org.workers.dev",
      "--match-id",
      "invite1",
    ]).baseUrl,
    "https://abcd1234-mons-link-api.lil-org.workers.dev",
  );
  for (const args of [
    [],
    ["--base-url", OPTIONS.baseUrl],
    ["--invite-id", "invite1"],
    ["--base-url", OPTIONS.baseUrl, "--invite-id"],
    [
      "--base-url",
      OPTIONS.baseUrl,
      "--invite-id",
      "invite1",
      "--invite-id",
      "invite2",
    ],
    ["--base-url", OPTIONS.baseUrl, "--invite-id", "invite/1"],
    ["--base-url", OPTIONS.baseUrl, "--invite-id", " invite1"],
    ["--base-url", OPTIONS.baseUrl, "--publish", "true"],
    ["--base-url", "https://untrusted.example", "--invite-id", "invite1"],
    ["--base-url", "http://api.mons.link", "--invite-id", "invite1"],
    [
      "--base-url",
      "https://user:secret@api.mons.link",
      "--invite-id",
      "invite1",
    ],
    [
      "--base-url",
      "https://api.mons.link?token=secret",
      "--invite-id",
      "invite1",
    ],
    ["--base-url", "https://api.mons.link:443/path", "--invite-id", "invite1"],
  ]) {
    assert.throws(
      () => parseArgs([...args, "--match-id", "invite1"]),
      /Usage:/,
    );
  }
});

test("verifies a public snapshot, heartbeat and reconnect without publishing", async () => {
  const state = harness((socket) => {
    socket.emit("message", Buffer.from(JSON.stringify(SNAPSHOT)), false);
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          type: "reaction",
          senderUid: "guest",
          reaction: REACTION,
        }),
      ),
      false,
    );
  });
  await smokeReactions(OPTIONS, state.dependencies);
  assert.equal(state.requests.length, 2);
  for (const request of state.requests) {
    assert.equal(
      request.url,
      "wss://api.mons.link/invites/invite1/reactions/socket?matchId=invite1",
    );
    assert.deepEqual(request.options, {
      origin: "https://mons.link",
      followRedirects: false,
      handshakeTimeout: 10_000,
      maxPayload: 16_384,
      perMessageDeflate: false,
    });
  }
  for (const socket of state.sockets) {
    assert.deepEqual(socket.sent, ["ping"]);
    assert.equal(socket.terminated, 1);
    assert.equal(socket.listenerCount("message"), 0);
  }
  assert.equal(state.timers.size, 0);
  assert.equal(state.logs.length, 1);
  assert.match(state.logs[0]!, /read-only snapshot, heartbeat and reconnect/);
  assert.equal(state.logs[0]!.includes(REACTION.uuid), false);
});

test("accepts empty snapshots and invite rematches", async () => {
  for (const reactions of [
    {},
    { host: { ...REACTION, matchId: "invite11" } },
  ]) {
    const state = harness((socket) => {
      socket.emit(
        "message",
        Buffer.from(JSON.stringify({ ...SNAPSHOT, reactions })),
        false,
      );
    });
    await smokeReactions(OPTIONS, state.dependencies);
    assert.equal(state.requests.length, 2);
  }
});

test("rejects malformed, binary, oversized and out-of-order messages", async () => {
  for (const fixture of [
    { value: "not-json" },
    { value: "pong" },
    { value: JSON.stringify({ ...SNAPSHOT, schemaVersion: 1 }) },
    { value: JSON.stringify(SNAPSHOT), binary: true },
    { value: "x".repeat(16_385) },
    {
      value: JSON.stringify({
        schemaVersion: 2,
        type: "reaction",
        senderUid: "host",
        reaction: REACTION,
      }),
    },
    {
      value: JSON.stringify({
        ...SNAPSHOT,
        reactions: { host: { ...REACTION, matchId: "another-invite" } },
      }),
    },
  ]) {
    const state = harness((socket) => {
      socket.emit("message", Buffer.from(fixture.value), fixture.binary);
    });
    await assert.rejects(
      smokeReactions(OPTIONS, state.dependencies),
      /invalid message|another invite/,
    );
    assert.equal(state.requests.length, 1);
    assert.equal(state.sockets[0]!.terminated, 1);
    assert.equal(state.timers.size, 0);
  }
});

test("stops on upgrade failures, early closure, send failures and duplicate snapshots", async () => {
  for (const fixture of [
    {
      open: (socket: FakeSocket) => socket.emit("error", new Error("secret")),
      expected: /WebSocket failed/,
    },
    {
      open: (socket: FakeSocket) => socket.emit("close"),
      expected: /closed before completion/,
    },
    {
      open: (socket: FakeSocket) => {
        let destroyed = false;
        socket.emit(
          "unexpected-response",
          {},
          {
            statusCode: 403,
            destroy: () => {
              destroyed = true;
            },
          },
        );
        assert.equal(destroyed, true);
      },
      expected: /upgrade returned 403/,
    },
    {
      open: (socket: FakeSocket) => {
        socket.sendError = new Error("secret");
        socket.emit("message", Buffer.from(JSON.stringify(SNAPSHOT)), false);
      },
      expected: /heartbeat failed/,
    },
    {
      open: (socket: FakeSocket) => {
        socket.respond = false;
        socket.emit("message", Buffer.from(JSON.stringify(SNAPSHOT)), false);
        socket.emit("message", Buffer.from(JSON.stringify(SNAPSHOT)), false);
      },
      expected: /invalid message/,
    },
  ]) {
    const state = harness(fixture.open);
    await assert.rejects(
      smokeReactions(OPTIONS, state.dependencies),
      fixture.expected,
    );
    assert.equal(state.requests.length, 1);
    assert.equal(state.sockets[0]!.terminated, 1);
    assert.equal(state.timers.size, 0);
  }
});

test("times out stalled handshakes and missing heartbeats and clears resources", async () => {
  for (const snapshot of [false, true]) {
    const state = harness((socket) => {
      socket.respond = false;
      if (snapshot) {
        socket.emit("message", Buffer.from(JSON.stringify(SNAPSHOT)), false);
      }
    });
    const pending = smokeReactions(OPTIONS, state.dependencies);
    await Promise.resolve();
    assert.equal(state.timers.size, 1);
    for (const timeout of state.timers.values()) {
      timeout();
    }
    await assert.rejects(pending, /timed out/);
    assert.equal(state.sockets[0]!.terminated, 1);
    assert.equal(state.timers.size, 0);
  }
});

test("rejects invalid direct options before connecting and sanitizes constructor errors", async () => {
  const state = harness();
  await assert.rejects(
    smokeReactions({ ...OPTIONS, inviteId: "" }, state.dependencies),
    /Usage:/,
  );
  assert.equal(state.requests.length, 0);
  await assert.rejects(
    smokeReactions(OPTIONS, {
      ...state.dependencies,
      connect: () => {
        throw new Error("secret");
      },
    }),
    /could not open its WebSocket/,
  );
});

test("negotiates v2 and validates bounded match presentation on initial connection and reconnect", async () => {
  const matchId = "invite11";
  const presentation = {
    matchId,
    players: {
      host: {
        matchId,
        actorUid: "host",
        emojiId: 1001,
        aura: "rainbow",
        revision: 2,
      },
      guest: {
        matchId,
        actorUid: "guest",
        emojiId: 3,
        aura: "none",
        revision: 0,
      },
    },
  };
  const state = harness((socket) => {
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({ ...SNAPSHOT, schemaVersion: 2, presentation }),
      ),
      false,
    );
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          type: "presentation",
          presentation: presentation.players.host,
        }),
      ),
      false,
    );
  });
  const options = parseArgs([
    "--base-url",
    OPTIONS.baseUrl,
    "--invite-id",
    OPTIONS.inviteId,
    "--match-id",
    matchId,
  ]);
  await smokeReactions(options, state.dependencies);
  assert.deepEqual(options, { ...OPTIONS, matchId });
  assert.equal(state.requests.length, 2);
  for (const request of state.requests) {
    assert.equal(
      request.url,
      "wss://api.mons.link/invites/invite1/reactions/socket?matchId=invite11",
    );
    assert.deepEqual(request.protocol, ["mons-reactions-v2", "mons-data-v1"]);
    assert.equal(request.options.maxPayload, 16_384);
  }
  assert.deepEqual(
    state.sockets.map((socket) => socket.sent),
    [["ping"], ["ping"]],
  );
  assert.match(state.logs[0]!, /v2 match presentation/);
  assert.equal(state.logs[0]!.includes("rainbow"), false);
});

test("rejects foreign presentation, missing v2 negotiation, and v1 downgrade", async () => {
  for (const fixture of [
    {
      message: {
        ...SNAPSHOT,
        schemaVersion: 2,
        presentation: { matchId: "other", players: {} },
      },
    },
    {
      message: {
        ...SNAPSHOT,
        schemaVersion: 2,
        presentation: { matchId: "invite1", players: {} },
      },
      protocol: "",
    },
    {
      message: {
        schemaVersion: 1,
        type: "snapshot",
        reactions: SNAPSHOT.reactions,
      },
    },
  ]) {
    const state = harness((socket) => {
      if (fixture.protocol !== undefined) socket.protocol = fixture.protocol;
      socket.emit(
        "message",
        Buffer.from(JSON.stringify(fixture.message)),
        false,
      );
    });
    await assert.rejects(
      smokeReactions({ ...OPTIONS, matchId: "invite1" }, state.dependencies),
      /invalid message|another match/,
    );
  }
  for (const matchId of ["other", "invite1/1", "invite101", ""]) {
    assert.throws(
      () =>
        parseArgs([
          "--base-url",
          OPTIONS.baseUrl,
          "--invite-id",
          OPTIONS.inviteId,
          "--match-id",
          matchId,
        ]),
      /Usage:/,
    );
  }
});

const LIVE = { ...OPTIONS, matchId: "invite11", live: true };
function roomSnapshot(
  matchId: string,
  actors: readonly string[] = ["host", "guest"],
) {
  const players = Object.fromEntries(
    actors.map((actorUid) => [
      actorUid,
      {
        matchId,
        actorUid,
        emojiId: actorUid === "host" ? 1 : 2,
        aura: "none",
        revision: 0,
      },
    ]),
  );
  return { ...SNAPSHOT, presentation: { matchId, players } };
}
const ROOM = roomSnapshot(LIVE.matchId);
const INVITE = { inviteId: LIVE.inviteId, revision: 1 };
const METADATA = {
  ...INVITE,
  hostId: "host",
  guestId: "guest",
  hostColor: "white",
  hostRematches: { state: "open", indices: [1] },
  guestRematches: { state: "open", indices: [1] },
  automatchStateHint: null,
  eventId: null,
  eventOwned: false,
};
const HOST_MATCH = {
  schemaVersion: 1,
  version: 2,
  color: "black",
  emojiId: 1,
  aura: "none",
  gameVariant: "Classic",
  fen: "initial",
  status: "active",
  flatMovesString: "",
  timer: { state: "idle" },
};
const MATCH = {
  ...INVITE,
  matchId: LIVE.matchId,
  hostPlayerId: "host",
  guestPlayerId: "guest",
  hostMatch: HOST_MATCH,
  guestMatch: { ...HOST_MATCH, color: "white", emojiId: 2 },
};

function liveHarness(opened: (socket: FakeSocket) => void, room = ROOM) {
  return harness((socket) => {
    if (socket.protocol === GAME_SOCKET_PROTOCOL) {
      socket.revisionHint = revisionFrame(room.presentation.matchId);
      opened(socket);
    } else socket.emit("message", Buffer.from(JSON.stringify(room)), false);
  });
}

function revisionFrame(matchId: string, revision = 1) {
  return {
    channel: "matches",
    message: {
      schemaVersion: 2,
      type: "revision",
      inviteId: LIVE.inviteId,
      matchId,
      revision,
    },
  };
}

function frame(channel: string, snapshot: unknown) {
  return {
    channel,
    message: { schemaVersion: 1, type: "snapshot", snapshot },
  };
}
const WAGERS_FRAME = frame("wagers", { ...INVITE, wagers: {} });
const REACTION_FRAME = { channel: "reaction", message: ROOM };

test("--live preserves both legacy checks and verifies one paired rematch socket", async () => {
  const args = [
    "--base-url",
    LIVE.baseUrl,
    "--invite-id",
    LIVE.inviteId,
    "--match-id",
    LIVE.matchId,
    "--live",
  ];
  assert.deepEqual(parseArgs(args), LIVE);
  assert.throws(() => parseArgs([...args, "--live"]), /Usage:/);
  assert.throws(() => parseArgs([...args, "false"]), /Usage:/);
  const state = liveHarness((socket) => {
    socket.revisionHint = revisionFrame(LIVE.matchId, 2);
    for (const value of [
      REACTION_FRAME,
      frame("matches", MATCH),
      WAGERS_FRAME,
      frame("matches", { ...MATCH, revision: 2 }),
    ]) {
      socket.emit("message", Buffer.from(JSON.stringify(value)), false);
      assert.deepEqual(socket.sent, []);
    }
    for (const value of [frame("metadata", METADATA), WAGERS_FRAME])
      socket.emit("message", Buffer.from(JSON.stringify(value)), false);
  });
  await smokeReactions(parseArgs(args), state.dependencies);
  assert.equal(state.requests.length, 3);
  assert.deepEqual(state.requests[2], {
    url: "wss://api.mons.link/invites/invite1/matches/invite11/live",
    protocol: ["mons-game-v2", "mons-data-v1"],
    options: {
      origin: "https://mons.link",
      followRedirects: false,
      handshakeTimeout: 10_000,
      maxPayload: GAME_SOCKET_MAX_MESSAGE_BYTES,
      perMessageDeflate: false,
    },
  });
  for (const socket of state.sockets) {
    assert.deepEqual(socket.sent, ["ping"]);
    assert.equal(socket.terminated, 1);
  }
  assert.equal(state.timers.size, 0);
  assert.match(state.logs[1]!, /four live game snapshots and heartbeat/);
});

for (const type of ["snapshot", "delta"]) {
  test(`--live rejects a v3 ${type} on the v2 game socket`, async () => {
    const { fen, flatMovesString: _moves, ...seat } = HOST_MATCH;
    const ordered = {
      channel: "matches",
      message: {
        type: "snapshot",
        schemaVersion: 3,
        snapshot: {
          ...MATCH,
          schemaVersion: 3,
          hostMatch: seat,
          guestMatch: { ...seat, color: "white", emojiId: 2 },
          checkpoint: { white: fen, black: fen },
          actions: "",
          result: null,
        },
      },
    };
    assert.ok(isGameSocketMessage(ordered));
    const state = liveHarness((socket) => {
      for (const value of [
        frame("metadata", METADATA),
        type === "snapshot" ? ordered : frame("matches", MATCH),
        WAGERS_FRAME,
        REACTION_FRAME,
      ])
        socket.emit("message", Buffer.from(JSON.stringify(value)), false);
      if (type === "delta") {
        socket.revisionHint = revisionFrame(LIVE.matchId, 2);
        const update = {
          channel: "matches",
          message: {
            ...INVITE,
            matchId: LIVE.matchId,
            type,
            schemaVersion: 3,
            baseRevision: 1,
            revision: 2,
            from: 0,
            playerId: "guest",
            append: "l10,5;l9,4",
            checkpoint: "next",
          },
        };
        assert.ok(isGameSocketMessage(update));
        socket.emit("message", Buffer.from(JSON.stringify(update)), false);
      }
    });
    await assert.rejects(
      smokeReactions(LIVE, state.dependencies),
      /received an invalid message/,
    );
  });
}

test("--live rejects a heartbeat that exposes a missed update", async () => {
  const state = liveHarness((socket) => {
    socket.revisionHint = revisionFrame(LIVE.matchId, 2);
    for (const value of [
      frame("matches", MATCH),
      WAGERS_FRAME,
      REACTION_FRAME,
      frame("metadata", METADATA),
    ])
      socket.emit("message", Buffer.from(JSON.stringify(value)), false);
  });
  await assert.rejects(
    smokeReactions(LIVE, state.dependencies),
    /received an invalid message/,
  );
  assert.equal(state.timers.size, 0);
});

test("--live accepts the base match and requires the requested rematch on at least one side", async () => {
  const empty = { state: "open", indices: [] };
  for (const [matchId, hostRematches, guestRematches, registered] of [
    [LIVE.inviteId, empty, empty, true],
    [LIVE.matchId, METADATA.hostRematches, empty, true],
    [LIVE.matchId, empty, METADATA.guestRematches, true],
    [LIVE.matchId, empty, empty, false],
    [
      LIVE.inviteId + "2",
      METADATA.hostRematches,
      METADATA.guestRematches,
      false,
    ],
  ] as const) {
    const room = roomSnapshot(matchId);
    const state = liveHarness((socket) => {
      for (const value of [
        frame("matches", { ...MATCH, matchId }),
        WAGERS_FRAME,
        { channel: "reaction", message: room },
        frame("metadata", { ...METADATA, hostRematches, guestRematches }),
      ])
        socket.emit("message", Buffer.from(JSON.stringify(value)), false);
    }, room);
    const result = smokeReactions({ ...LIVE, matchId }, state.dependencies);
    if (registered) await result;
    else
      await assert.rejects(
        result,
        /Live game smoke received an invalid message/,
      );
    assert.deepEqual(state.sockets[2]!.sent, registered ? ["ping"] : []);
    assert.equal(state.timers.size, 0);
  }
});

test("--live requires initial appearances for every rematch participant and stored match", async () => {
  const empty = { state: "open", indices: [] };
  const base = { ...METADATA, hostRematches: empty, guestRematches: empty };
  const hostOnly = { ...METADATA, guestRematches: empty };
  const guestOnly = { ...METADATA, hostRematches: empty };
  const hostProposed = { ...MATCH, guestMatch: null };
  const guestProposed = { ...MATCH, hostMatch: null };
  for (const [metadata, match, actors, valid] of [
    [METADATA, MATCH, ["host"], false],
    [METADATA, MATCH, ["guest"], false],
    [METADATA, hostProposed, ["host"], false],
    [METADATA, guestProposed, ["guest"], false],
    [hostOnly, hostProposed, ["host"], true],
    [guestOnly, guestProposed, ["guest"], true],
    [hostOnly, MATCH, ["host"], false],
    [guestOnly, MATCH, ["guest"], false],
    [base, { ...MATCH, matchId: LIVE.inviteId }, ["host"], false],
    [base, { ...MATCH, matchId: LIVE.inviteId }, ["guest"], false],
    [base, { ...hostProposed, matchId: LIVE.inviteId }, ["host"], true],
    [
      base,
      { ...MATCH, matchId: LIVE.inviteId, hostMatch: null, guestMatch: null },
      [],
      false,
    ],
  ] as const) {
    const { matchId } = match;
    const room = roomSnapshot(matchId);
    const reaction = {
      channel: "reaction",
      message: roomSnapshot(matchId, actors),
    };
    const state = liveHarness((socket) => {
      for (const value of [
        frame("metadata", metadata),
        frame("matches", match),
        reaction,
        WAGERS_FRAME,
      ])
        socket.emit("message", Buffer.from(JSON.stringify(value)), false);
    }, room);
    const result = smokeReactions({ ...LIVE, matchId }, state.dependencies);
    if (valid) await result;
    else
      await assert.rejects(
        result,
        /Live game smoke received an invalid message/,
      );
    assert.deepEqual(state.sockets[2]!.sent, valid ? ["ping"] : []);
    assert.equal(state.timers.size, 0);
  }
});

test("--live cannot replace a missing welcome appearance with a later event", async () => {
  const state = liveHarness((socket) => {
    for (const value of [
      { channel: "reaction", message: roomSnapshot(LIVE.matchId, ["host"]) },
      {
        channel: "reaction",
        message: {
          schemaVersion: 2,
          type: "presentation",
          presentation: { ...ROOM.presentation.players.guest!, revision: 1 },
        },
      },
      WAGERS_FRAME,
      frame("matches", MATCH),
      frame("metadata", METADATA),
    ])
      socket.emit("message", Buffer.from(JSON.stringify(value)), false);
  });
  await assert.rejects(
    smokeReactions(LIVE, state.dependencies),
    /Live game smoke received an invalid message/,
  );
  assert.deepEqual(state.sockets[2]!.sent, []);
});

test("--live rejects unpaired or mismatched targets and malformed snapshots", async () => {
  const metadata = frame("metadata", METADATA);
  for (const values of [
    [frame("metadata", { ...METADATA, guestId: null })],
    [metadata, frame("matches", { ...MATCH, guestPlayerId: "other" })],
    [frame("matches", { ...MATCH, matchId: LIVE.inviteId })],
    [frame("wagers", { ...INVITE, inviteId: "other", wagers: {} })],
    [{ channel: "reaction", message: SNAPSHOT }],
    [REACTION_FRAME, frame("metadata", { ...METADATA, hostId: "other" })],
    [metadata, { ...REACTION_FRAME, schemaVersion: 1 }],
    [metadata, ROOM],
    [metadata, REACTION_FRAME, REACTION_FRAME],
    [metadata, frame("matches", MATCH), REACTION_FRAME, "pong"],
  ]) {
    const state = liveHarness((socket) => {
      for (const value of values)
        socket.emit(
          "message",
          Buffer.from(value === "pong" ? value : JSON.stringify(value)),
          false,
        );
      socket.emit("close");
    });
    await assert.rejects(
      smokeReactions(LIVE, state.dependencies),
      /Live game smoke received an invalid message/,
    );
    assert.deepEqual(state.sockets[2]!.sent, []);
    assert.equal(state.sockets[2]!.terminated, 1);
    assert.equal(state.timers.size, 0);
  }
});

test("--live fails explicitly when a staged Worker lacks the endpoint", async () => {
  const state = liveHarness((socket) => {
    socket.emit("unexpected-response", {}, { statusCode: 404, destroy() {} });
  });
  await assert.rejects(
    smokeReactions(LIVE, state.dependencies),
    /Live game smoke upgrade returned 404/,
  );
  assert.equal(state.requests.length, 3);
  assert.equal(state.timers.size, 0);
});
