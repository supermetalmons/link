import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { applicationDataHeaders } from "@mons/shared/data-contract";
import {
  ALPHANUMERIC_CHARACTERS,
  INVITE_ID_RANDOM_LENGTH,
} from "@mons/shared/ids";
import {
  MATCH_SNAPSHOT_PATH,
  isCreateInviteResponse,
  isJoinInviteResponse,
  isEndRematchResponse,
  isReadMatchSnapshotResponse,
  type CreateInviteRequest,
  type JoinInviteRequest,
  type EndRematchRequest,
} from "@mons/shared/game-sessions";
import { buildSessionRevokeToken } from "@mons/shared/session-auth";
import {
  createSessionRequest,
  createToolSession,
  refreshToolSession,
  revokeToolSession,
  SessionRequestError,
  type ToolSession,
} from "./sessions.ts";

export const benchmarkSite = "https://mons.link";
export const benchmarkApi = "https://api.mons.link";
const maxAttempts = 3;
const requestTimeoutMs = 15_000;

export type BenchmarkParticipant = {
  session: ToolSession;
  creation: ReturnType<typeof createSessionRequest>;
};

async function retrySessionRequest<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (
        !(error instanceof SessionRequestError) ||
        (!error.retryable && error.retryAfterMs === undefined) ||
        attempt >= maxAttempts
      )
        throw error;
      if (error.retryAfterMs)
        await new Promise<void>((resolve) =>
          setTimeout(resolve, error.retryAfterMs),
        );
    }
  }
}

type BenchmarkRequest =
  | [path: `${typeof MATCH_SNAPSHOT_PATH}?${string}`]
  | [path: "/invites/create", body: CreateInviteRequest]
  | [path: "/invites/join", body: JoinInviteRequest]
  | [path: "/rematches/end", body: EndRematchRequest];

async function isTransientLeaseConflict(response: Response): Promise<boolean> {
  const value: unknown = await response.json().catch(() => null);
  return (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === 3 &&
    "ok" in value &&
    value.ok === false &&
    "error" in value &&
    value.error === "aborted" &&
    "message" in value &&
    (value.message === "invite-busy" || value.message === "invite-lease-lost")
  );
}

async function request(
  fetcher: typeof fetch,
  session: ToolSession,
  ...[path, body]: BenchmarkRequest
) {
  const url = new URL(path, benchmarkApi);
  const payload = body && JSON.stringify(body);
  let interruption: Error | undefined;
  let challenged = false;
  let needsRefresh = false;
  for (let attempt = 1; ; attempt++) {
    if (needsRefresh || session.accessExpiresAtMs <= Date.now() + 30_000) {
      const result = await retrySessionRequest(() =>
        refreshToolSession(benchmarkApi, session, fetcher),
      );
      Object.assign(session, result);
      needsRefresh = false;
    }
    const headers = applicationDataHeaders(
      {
        Origin: benchmarkSite,
        Authorization: "Bearer " + session.accessToken,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      url,
    );
    let response: Response;
    let text = "";
    try {
      response = await fetcher(url, {
        headers,
        method: body ? "POST" : "GET",
        ...(payload && { body: payload }),
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (response.status === 200) {
        text = await response.text();
      } else if (body && response.status === 409 && attempt < maxAttempts) {
        if (await isTransientLeaseConflict(response)) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, 100 * attempt),
          );
          continue;
        }
      } else {
        void response.body?.cancel().catch(() => undefined);
        if (response.status >= 500)
          throw Error("Gameplay API returned " + response.status);
      }
    } catch (error) {
      if (!body || attempt >= maxAttempts) throw error;
      interruption ??=
        error instanceof Error
          ? error
          : new Error("Gameplay API request interrupted");
      continue;
    }

    if (response.status === 401 && !challenged && attempt < maxAttempts) {
      challenged = true;
      needsRefresh = true;
      continue;
    }
    assert.equal(
      response.status,
      200,
      "Gameplay API returned " + response.status,
    );
    return { value: JSON.parse(text) as unknown, interruption };
  }
}

export async function readBenchmarkMatch(
  fetcher: typeof fetch,
  host: BenchmarkParticipant,
  inviteId: string,
) {
  const { value } = await request(
    fetcher,
    host.session,
    `${MATCH_SNAPSHOT_PATH}?playerId=${host.session.uid}&matchId=${inviteId}`,
  );
  assert(
    isReadMatchSnapshotResponse(value) &&
      value.match &&
      value.playerId === host.session.uid &&
      value.matchId === inviteId,
    "Benchmark match does not match the host and invite",
  );
  return value.match;
}

export async function withBenchmarkSeries<T>(
  fetcher: typeof fetch,
  play: (
    host: BenchmarkParticipant,
    guest: BenchmarkParticipant,
    spectator: BenchmarkParticipant,
    inviteId: string,
  ) => Promise<T>,
): Promise<T> {
  const inviteId = Array.from(
    { length: INVITE_ID_RANDOM_LENGTH },
    () => ALPHANUMERIC_CHARACTERS[randomInt(ALPHANUMERIC_CHARACTERS.length)],
  ).join("");
  const revokeTokens: string[] = [];
  async function create() {
    const creation = createSessionRequest();
    revokeTokens.push(
      buildSessionRevokeToken(creation.sessionId, creation.revokeSecret),
    );
    const session = await createToolSession(benchmarkApi, fetcher, creation);
    return { session, creation };
  }
  try {
    const host = await create();
    const guest = await create();
    const spectator = await create();
    assert.equal(
      new Set([host, guest, spectator].map((p) => p.session.uid)).size,
      3,
      "Expected three distinct participants",
    );

    const operation = () => ({ inviteId, operationId: randomUUID() });
    const created = await request(fetcher, host.session, "/invites/create", {
      ...operation(),
      emojiId: 1,
      aura: "none",
    });
    assert(
      isCreateInviteResponse(created.value) &&
        created.value.inviteId === inviteId &&
        created.value.hostId === host.session.uid,
      "Invalid benchmark creation receipt",
    );

    let interruption = created.interruption;
    try {
      const joined = await request(fetcher, guest.session, "/invites/join", {
        ...operation(),
        emojiId: 2,
        aura: "none",
      });
      assert(
        isJoinInviteResponse(joined.value) &&
          joined.value.joined &&
          joined.value.inviteId === inviteId &&
          joined.value.guestId === guest.session.uid,
        "Invalid benchmark join receipt",
      );
      interruption ??= joined.interruption;
    } catch (cause) {
      throw new Error(
        `Cannot confirm the guest for benchmark invite ${inviteId}. Series end skipped.`,
        { cause },
      );
    }
    try {
      if (interruption) throw interruption;
      return await play(host, guest, spectator, inviteId);
    } finally {
      const { value } = await request(
        fetcher,
        host.session,
        "/rematches/end",
        operation(),
      );
      assert(
        isEndRematchResponse(value) &&
          value.actorUid === host.session.uid &&
          value.inviteId === inviteId,
        "Series cleanup failed",
      );
    }
  } finally {
    const cleanup = await Promise.allSettled(
      revokeTokens.map((token) =>
        retrySessionRequest(() =>
          revokeToolSession(benchmarkApi, token, fetcher),
        ),
      ),
    );
    assert(
      cleanup.every((r) => r.status === "fulfilled"),
      "Session cleanup failed",
    );
  }
}
