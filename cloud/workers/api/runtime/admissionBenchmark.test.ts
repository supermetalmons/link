import {
  APPLICATION_DATA_EPOCH,
  APPLICATION_DATA_HEADER,
  APPLICATION_DATA_SOCKET_PROTOCOL,
  GAME_PROTOCOL_ACCEPT,
  ROUND_SYNC_ACCEPT,
} from "@mons/shared/data-contract";
import { isReadGameBootstrapResponse } from "@mons/shared/game-bootstrap";
import {
  GAME_SOCKET_PROTOCOL,
  ORDERED_GAME_SOCKET_PROTOCOL,
  isGameSocketMessage,
} from "@mons/shared/game-socket";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { handleFetch } from "../src/router.ts";
import { issueSessionAccessToken } from "../src/sessionAuth.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import { runInCanonicalMatchRoom } from "./canonicalMatchTestFixture.ts";
import {
  acceptGameSocket,
  closeGameSockets,
  gameSocketFixture,
} from "./gameSocketFixture.ts";

const welcomeChannels = ["matches", "metadata", "reaction", "wagers"] as const;

async function waitForWelcome({
  frames,
  socket,
}: ReturnType<typeof acceptGameSocket>) {
  const ready = Promise.withResolvers<void>();
  const fail = (reason: string) => {
    const received = frames.map((frame) => frame?.channel ?? "invalid");
    const missing = welcomeChannels.filter((name) => !received.includes(name));
    ready.reject(
      new Error(
        `Incomplete welcome (${reason}). Received ${received.join(", ") || "none"}. Missing ${missing.join(", ")}`,
      ),
    );
  };
  const check = () => {
    if (frames.length >= welcomeChannels.length) ready.resolve();
  };
  const onClose = ({ code }: CloseEvent) => fail(`close ${code}`);
  const onError = () => fail("socket error");
  const timeout = setTimeout(() => fail("timeout"), 2_000);
  socket.addEventListener("message", check);
  socket.addEventListener("close", onClose);
  socket.addEventListener("error", onError);
  try {
    check();
    if (socket.readyState === WebSocket.CLOSED) fail("already closed");
    await ready.promise;
  } finally {
    clearTimeout(timeout);
    socket.removeEventListener("message", check);
    socket.removeEventListener("close", onClose);
    socket.removeEventListener("error", onError);
  }
}

async function measure(
  name: string,
  spectators: number,
  concurrency: number,
  run: (index: number) => Promise<number>,
) {
  const samples: number[] = [];
  for (let batch = -5; batch < 50; batch++) {
    const elapsed = await Promise.all(
      Array.from({ length: concurrency }, (_, index) => run(index)),
    );
    if (batch >= 0) samples.push(...elapsed);
  }
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1];
  console.info(
    JSON.stringify({
      name,
      spectators,
      concurrency,
      requests: samples.length,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      meanMs: samples.reduce((sum, sample) => sum + sample, 0) / samples.length,
    }),
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeGameSockets();
});

const mode = process.env.VITE_BENCHMARK_ADMISSION;
const ordered = mode === "1";
const protocol = ordered ? ORDERED_GAME_SOCKET_PROTOCOL : GAME_SOCKET_PROTOCOL;
it.runIf(ordered || mode === "v2").each([
  { spectators: 16, uid: "g".repeat(28), network: "192.0.2" },
  { spectators: 128, uid: "h".repeat(28), network: "198.51.100" },
])(
  `benchmarks warm ${protocol} admission with $spectators spectators`,
  { timeout: 60_000 },
  async ({ spectators, uid, network }) => {
    await activateCanonicalApplicationFixture();
    const { inviteId, matchId, room } = await gameSocketFixture({
      guestId: uid,
    });
    const local: Env = {
      ...env,
      SESSION_JWT_KEYS: JSON.stringify({
        activeKid: "test",
        keys: { test: "A".repeat(43) },
      }),
    };
    const { accessToken } = await issueSessionAccessToken(
      { uid, sessionId: crypto.randomUUID() },
      local,
      Date.now(),
    );
    const url = `https://api.mons.link/invites/${inviteId}`;
    await measure(protocol + " guest-bootstrap", 0, 1, async () => {
      const request = new Request(`${url}/bootstrap`, {
        headers: {
          Accept: ordered ? ROUND_SYNC_ACCEPT : GAME_PROTOCOL_ACCEPT,
          [APPLICATION_DATA_HEADER]: String(APPLICATION_DATA_EPOCH),
          Origin: "https://mons.link",
          Authorization: `Bearer ${accessToken}`,
        },
      });
      const context = createExecutionContext();
      const start = performance.now();
      const response = await handleFetch(request, local, context);
      const body = await response.json();
      const elapsed = performance.now() - start;
      await waitOnExecutionContext(context);
      expect(response.status).toBe(200);
      expect(isReadGameBootstrapResponse(body)).toBe(true);
      expect(body).toMatchObject({
        viewer: { role: "guest" },
        match: { matchId, ...(ordered && { schemaVersion: 3 }) },
      });
      return elapsed;
    });
    async function openSocket(index: number, guest: boolean, keepOpen = false) {
      const request = new Request(`${url}/matches/${matchId}/live`, {
        headers: {
          Upgrade: "websocket",
          Origin: "https://mons.link",
          "CF-Connecting-IP": `${network}.${index + 1}`,
          "Sec-WebSocket-Protocol": `${protocol}, ${APPLICATION_DATA_SOCKET_PROTOCOL}${guest ? `, bearer.${accessToken}` : ""}`,
        },
      });
      const context = createExecutionContext();
      const start = performance.now();
      const response = await handleFetch(request, local, context);
      const elapsed = performance.now() - start;
      expect(response.status).toBe(101);
      const game = acceptGameSocket(response, protocol);
      await waitForWelcome(game);
      await waitOnExecutionContext(context);
      const { frames, socket } = game;
      expect(socket.readyState).toBe(WebSocket.OPEN);
      expect(frames.map(({ channel }) => channel).sort()).toEqual(
        welcomeChannels,
      );
      expect(
        frames.every(
          (frame) =>
            isGameSocketMessage(frame) && frame.message.type === "snapshot",
        ),
      ).toBe(true);
      expect(
        frames.find((frame) => frame.channel === "matches")?.message
          .schemaVersion,
      ).toBe(ordered ? 3 : 1);
      if (!keepOpen) {
        const closed = Promise.withResolvers<void>();
        socket.addEventListener("close", () => closed.resolve(), {
          once: true,
        });
        socket.close(1000);
        await closed.promise;
      }
      return elapsed;
    }
    for (let i = 0; i < spectators; i++) await openSocket(4 + i, false, true);
    await measure(protocol + " guest-socket", spectators, 1, (index) =>
      openSocket(index, true),
    );
    await measure(protocol + " spectator-socket", spectators, 4, (index) =>
      openSocket(index, false),
    );

    const report = await runInCanonicalMatchRoom(room, (_instance, state) => {
      const reads = state
        .getWebSockets()
        .map((socket) => vi.spyOn(socket, "deserializeAttachment"));
      expect(reads).toHaveLength(spectators);
      const lists = vi.spyOn(state, "getWebSockets");
      return () => ({
        name: "guest-socket",
        protocol,
        spectators: reads.length,
        getWebSockets: lists.mock.calls.length,
        existingAttachmentReads: reads.reduce(
          (sum, read) => sum + read.mock.calls.length,
          0,
        ),
      });
    });
    await openSocket(0, true, true);
    console.info(JSON.stringify(report()));
  },
);
