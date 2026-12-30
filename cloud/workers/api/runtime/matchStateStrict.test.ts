import { classic } from "./roundFixture.ts";
import { applyCanonicalTestMigrations } from "./canonicalTestMigrations.ts";
import {
  canonicalMatchEnvironment,
  setMoveWriteControl,
} from "./canonicalMatchTestFixture.ts";
import { activateCanonicalApplicationFixture } from "./applicationRoomFixture.ts";
import { canonicalMatchRpc as getMatchStateRpc } from "./canonicalMatchTestFixture.ts";
import { inviteDocumentFixture } from "../test/inviteDocumentFixture.ts";
import {
  matchCreationFixture,
  matchRecordFixture,
} from "../test/matchRecordFixture.ts";
import { unwrapMatchStateWireFixture } from "../test/matchRecordFixture.ts";
import type { D1Migration } from "cloudflare:test";
import { env as baseEnv } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createGameplayRepository } from "../src/gameplayRepository.ts";
import { canonicalMatchOperations } from "../src/matchStateClient.ts";
import { readMatchStateRoutes } from "../src/matchStateD1.ts";
import { readMatchStateRecord } from "../src/matchStateRouting.ts";

import { createMatchStateSource } from "../src/matchStateSource.ts";
const env = canonicalMatchEnvironment(baseEnv);

const db = env.PROFILE_GAMES_DB;
const testEnv = env as Env & { TEST_D1_MIGRATIONS: D1Migration[] };

beforeAll(async () => {
  await applyCanonicalTestMigrations(db, testEnv.TEST_D1_MIGRATIONS);
  await activateCanonicalApplicationFixture();
  await setMoveWriteControl(db, "active");
  await db
    .prepare(
      `UPDATE match_state_control SET backend = 'durable', state = 'active', epoch = 2,
    candidate_version_id = 'strict', import_id = 'import',
    source_digest = ?, verified_digest = ?, fence_digest = ?,
    source_record_count = 0, source_claim_count = 0, source_bundle_count = 0,
    verified_at_ms = 1, activated_at_ms = 1 WHERE singleton = 1`,
    )
    .bind("a".repeat(64), "a".repeat(64), "b".repeat(64))
    .run();
  await db
    .prepare(
      `INSERT INTO match_state_write_admissions
    (admission_id, backend, epoch, freeze_generation, kind, resources_json, phase, created_at_ms)
    VALUES ('retained-evidence', 'rtdb', 1, 0, 'historical', '[]', 'uncertain', 1)`,
    )
    .run();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db
    .prepare(
      "UPDATE match_state_control SET state = 'active' WHERE singleton = 1",
    )
    .run();
});

function strictEnv(overrides: Partial<Env> = {}): Env {
  return new Proxy(
    { ...env, ...overrides },
    {
      get(target, property, receiver) {
        if (
          [
            "FIREBASE_RTDB_URL",
            "GAMEPLAY_SERVICE_ACCOUNT_EMAIL",
            "GAMEPLAY_SERVICE_ACCOUNT_PRIVATE_KEY",
          ].includes(String(property))
        ) {
          throw new Error(`retired-firebase-configuration:${String(property)}`);
        }
        return Reflect.get(target, property, receiver);
      },
    },
  );
}

async function admissions() {
  return (
    await db
      .prepare(
        "SELECT * FROM match_state_write_admissions ORDER BY admission_id",
      )
      .all()
  ).results;
}

function input() {
  const inviteId = `strict-${crypto.randomUUID()}`;
  return { inviteId, matchId: inviteId, playerId: "strict-player" };
}

describe("strict match runtime", () => {
  it("rejects retained Firebase authority without reading credentials or making a request", async () => {
    const before = await admissions();
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected-outbound-request"));
    const retiredDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "withSession")
          return () => ({
            prepare: (query: string) => {
              const statement = {
                bind: () => statement,
                all: async () => {
                  const row = await statement.first();
                  return { success: true, results: row ? [row] : [] };
                },
                first: async () =>
                  query.includes("FROM match_state_control")
                    ? {
                        backend: "rtdb",
                        state: "active",
                        epoch: 1,
                        freeze_generation: 0,
                      }
                    : null,
              };
              return statement;
            },
            batch: (statements: Array<{ first: () => Promise<unknown> }>) =>
              Promise.all(
                statements.map(async (statement) => {
                  const row = await statement.first();
                  return { success: true, results: row ? [row] : [] };
                }),
              ),
          });
        return Reflect.get(target, property, receiver);
      },
    });
    const workerEnv = strictEnv({ PROFILE_GAMES_DB: retiredDb });
    const source = createMatchStateSource(workerEnv);
    await expect(
      source.readMatchRecord({ playerId: "player", matchId: "invite" }),
    ).rejects.toThrow("match-state-durable-authority-required");
    await expect(canonicalMatchOperations(workerEnv)).rejects.toThrow(
      "match-state-durable-authority-required",
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(await admissions()).toEqual(before);
  });
  it("constructs defaults and persists canonical records without Firebase or cutover admission writes", async () => {
    const before = await admissions();
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected-outbound-request"));
    const workerEnv = strictEnv();
    createGameplayRepository(workerEnv);
    const source = createMatchStateSource(workerEnv);
    const request = input();
    await source.createMatchRecords!({
      inviteId: request.inviteId,
      transitionId: "create",
      records: [
        {
          ...request,
          playerId: "strict-opponent",
          marker: "opponent-created",
          value: matchCreationFixture({ color: "black", fen: classic.initial }),
        },
        {
          ...request,
          marker: "created",
          value: matchCreationFixture({
            color: "white",
            fen: classic.initial,
            flatMovesString: "",
          }),
        },
      ],
    });
    const operations = await canonicalMatchOperations(workerEnv);
    expect(
      await operations.submitCanonical({
        ...request,
        opponentId: "strict-opponent",
        previousFlatMovesString: "",
        flatMovesString: classic.first.input,
        fen: classic.first.fen,
      }),
    ).toMatchObject({ outcome: "applied" });
    expect(
      await source.readMatchRecord({
        playerId: request.playerId,
        matchId: request.matchId,
      }),
    ).toMatchObject({ fen: classic.first.fen, sessionCreation: "created" });
    expect(await admissions()).toEqual(before);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("checks ordinary rematch clocks in the creation request and rechecks older replies", async () => {
    const request = input();
    const matchId = request.inviteId + "1";
    const approval = {
      inviteId: request.inviteId,
      matchId,
      hostId: request.playerId,
      guestId: "strict-opponent",
      epoch: 2,
      transitionId: "approve",
    };
    const rpc = getMatchStateRpc(env, request.inviteId);
    let legacy = false;
    const prepare = vi.fn(async () => ({ ok: true, value: false }));
    const create = vi.fn(
      async (input: Parameters<typeof rpc.createCanonicalMatch>[0]) => {
        const reply = await rpc.createCanonicalMatch(input);
        if (legacy && reply.ok) delete reply.value.clockFreeMatchId;
        return reply;
      },
    );
    const source = createMatchStateSource(
      strictEnv({
        INVITE_REACTIONS: new Proxy(env.INVITE_REACTIONS, {
          get(target, property, receiver) {
            if (property === "getByName")
              return () => ({
                createCanonicalMatch: create,
                prepareExistingRematch: prepare,
              });
            return Reflect.get(target, property, receiver);
          },
        }),
      }),
    );
    const records = [approval.hostId, approval.guestId].map(
      (playerId, index) => ({
        playerId,
        matchId,
        marker: playerId + "-created",
        value: matchCreationFixture({
          color: index === 0 ? "white" : "black",
          fen: classic.initial,
        }),
      }),
    );
    const common = { inviteId: request.inviteId, sessionCommitEpoch: 2 };
    await source.createMatchRecords({
      ...common,
      transitionId: "propose",
      records: records.slice(0, 1),
    });
    const accept = {
      ...common,
      transitionId: approval.transitionId,
      approval,
      records: records.slice(1),
    };
    await source.createMatchRecords(accept);
    expect(prepare).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(2);
    legacy = true;
    await source.createMatchRecords(accept);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(approval);
  });

  it("allows reads while frozen and blocks writes without changing retained evidence", async () => {
    const before = await admissions();
    const request = input();
    const workerEnv = strictEnv();
    const source = createMatchStateSource(workerEnv);
    await source.createMatchRecords!({
      inviteId: request.inviteId,
      transitionId: "create",
      records: [
        {
          ...request,
          marker: "created",
          value: matchCreationFixture({ color: "white", fen: classic.initial }),
        },
      ],
    });
    await db
      .prepare(
        "UPDATE match_state_control SET state = 'frozen' WHERE singleton = 1",
      )
      .run();
    expect(
      await readMatchStateRecord(workerEnv, {
        playerId: request.playerId,
        matchId: request.matchId,
      }),
    ).toMatchObject({ fen: classic.initial });
    await expect(canonicalMatchOperations(workerEnv)).rejects.toThrow(
      "match-state-writes-disabled",
    );
    await expect(
      source.createMatchRecords!({
        inviteId: request.inviteId,
        transitionId: "retry",
        records: [],
      }),
    ).rejects.toThrow("match-state-writes-disabled");
    expect(await admissions()).toEqual(before);
  });

  for (const operation of ["move", "surrender"] as const) {
    it(`replays a committed ${operation} after a lost DO reply without another revision`, async () => {
      const before = await admissions();
      const fetcher = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected-outbound-request"));
      const request = input();
      const source = createMatchStateSource(strictEnv());
      await source.createMatchRecords!({
        inviteId: request.inviteId,
        transitionId: "create",
        records: [
          {
            ...request,
            playerId: "strict-opponent",
            marker: "opponent-created",
            value: matchCreationFixture({
              color: "black",
              fen: classic.initial,
            }),
          },
          {
            ...request,
            marker: "created",
            value: matchCreationFixture({
              color: "white",
              fen: classic.initial,
              flatMovesString: "",
              status: "",
              timer: "4;12345",
              aura: "rainbow",
            }),
          },
        ],
      });
      const rpc = getMatchStateRpc(env, request.inviteId);
      const readPair = async () =>
        unwrapMatchStateWireFixture(
          await rpc.readCanonicalMatchPair({
            ...request,
            epoch: 2,
            opponentId: null,
          }),
        );
      const initial = await readPair();
      let loseReply = true;
      const loseFirstReply = async <Work extends PromiseLike<unknown>>(
        work: Work,
      ): Promise<Awaited<Work>> => {
        const result = await work;
        expect(result).toMatchObject({ ok: true });
        if (loseReply) {
          loseReply = false;
          throw new Error("injected-lost-do-response");
        }
        return result;
      };
      const workerEnv = new Proxy(strictEnv(), {
        get(target, property, receiver) {
          if (property === "INVITE_REACTIONS")
            return {
              getByName: () => ({
                submitCanonicalMove: (
                  value: Parameters<typeof rpc.submitCanonicalMove>[0],
                ) => loseFirstReply(rpc.submitCanonicalMove(value)),
                surrenderCanonicalMatch: (
                  value: Parameters<typeof rpc.surrenderCanonicalMatch>[0],
                ) => loseFirstReply(rpc.surrenderCanonicalMatch(value)),
              }),
            };
          return Reflect.get(target, property, receiver);
        },
      });
      const operations = await canonicalMatchOperations(workerEnv);
      const execute = () =>
        operation === "move"
          ? operations.submitCanonical({
              ...request,
              opponentId: "strict-opponent",
              previousFlatMovesString: "",
              flatMovesString: classic.first.input,
              fen: classic.first.fen,
            })
          : operations.surrenderCanonical(request);
      await expect(execute()).rejects.toThrow("injected-lost-do-response");
      const committed = await readPair();
      expect(committed).toEqual({
        ...initial,
        revision: initial.revision + 1,
        playerMatch: {
          ...matchRecordFixture(initial.playerMatch),
          ...(operation === "move"
            ? { fen: classic.first.fen, flatMovesString: classic.first.input }
            : { status: "surrendered" }),
        },
      });
      await expect(execute()).resolves.toEqual({
        ok: true,
        inviteId: request.inviteId,
        matchId: request.matchId,
        actorUid: request.playerId,
        ...(operation === "move" ? { outcome: "already-applied" } : {}),
      });
      expect(await readPair()).toEqual(committed);
      expect(await admissions()).toEqual(before);
      expect(fetcher).not.toHaveBeenCalled();
    });
  }

  for (const admittedEpoch of [undefined, 2]) {
    for (const control of [
      {
        name: "frozen",
        row: { state: "frozen" },
        message: "match-state-writes-disabled",
      },
      {
        name: "draining",
        row: { state: "draining" },
        message: "match-state-writes-disabled",
      },
      {
        name: "changed epoch",
        row: { epoch: 3 },
        message: "match-state-durable-authority-required",
      },
      {
        name: "changed backend",
        row: { backend: "rtdb" },
        message: "match-state-durable-authority-required",
      },
      {
        name: "unreadable",
        row: null,
        message: "match-state-control-unavailable",
      },
    ]) {
      const mode = admittedEpoch === undefined ? "fallback" : "admitted epoch";
      it(`rechecks ${control.name} authority before every canonical command with ${mode}`, async () => {
        const before = await admissions();
        let changed = false;
        let reads = 0;
        const authorityDb = new Proxy(db, {
          get(target, property, receiver) {
            if (property === "withSession")
              return (constraint: D1SessionBookmark) => {
                expect(constraint).toBe("first-primary");
                return {
                  prepare: (query: string) => ({
                    all: async () => {
                      reads++;
                      expect(query).toContain("match_state_control");
                      if (changed && control.row === null) {
                        throw new Error("injected-authority-unavailable");
                      }
                      const result = await db
                        .withSession("first-primary")
                        .prepare(query)
                        .all();
                      return {
                        ...result,
                        results: result.results.map((row) =>
                          changed ? { ...row, ...control.row } : row,
                        ),
                      };
                    },
                  }),
                };
              };
            return Reflect.get(target, property, receiver);
          },
        });
        const getByName = vi.fn(() => {
          throw new Error("unexpected-do-call");
        });
        const workerEnv = new Proxy(
          strictEnv({ PROFILE_GAMES_DB: authorityDb }),
          {
            get(target, property, receiver) {
              if (property === "INVITE_REACTIONS") return { getByName };
              return Reflect.get(target, property, receiver);
            },
          },
        );
        const operations = await canonicalMatchOperations(
          workerEnv,
          admittedEpoch,
        );
        let expectedReads = admittedEpoch === undefined ? 1 : 0;
        expect(reads).toBe(expectedReads);
        changed = true;
        const request = input();
        const timerRequest = { ...request, opponentId: "strict-opponent" };
        for (const execute of [
          () =>
            operations.submitCanonical({
              ...request,
              opponentId: "strict-opponent",
              previousFlatMovesString: "",
              flatMovesString: classic.first.input,
              fen: classic.first.fen,
            }),
          () => operations.surrenderCanonical(request),
          () => operations.startCanonical(timerRequest),
          () =>
            operations.claimCanonical(
              timerRequest,
              inviteDocumentFixture({
                eventOwned: true,
                eventId: "event-one",
                guestId: "strict-opponent",
              }),
            ),
        ]) {
          await expect(execute()).rejects.toThrow(control.message);
          expect(reads).toBe(++expectedReads);
          expect(getByName).not.toHaveBeenCalled();
        }
        expect(await admissions()).toEqual(before);
      });
    }
  }

  it("guards route registration after creation and leaves a failed registration replayable", async () => {
    const before = await admissions();
    const request = input();
    let calls = 0;
    let freeze = true;
    const workerEnv = new Proxy(strictEnv(), {
      get(target, property, receiver) {
        if (property === "INVITE_REACTIONS")
          return {
            getByName: () => ({
              createCanonicalMatch: async () => {
                calls++;
                if (freeze)
                  await db
                    .prepare(
                      "UPDATE match_state_control SET state = 'frozen' WHERE singleton = 1",
                    )
                    .run();
                return {
                  ok: true,
                  value: { records: [], changedMatchIds: [] },
                };
              },
            }),
          };
        return Reflect.get(target, property, receiver);
      },
    });
    const creation = {
      inviteId: request.inviteId,
      transitionId: "create",
      records: [
        {
          ...request,
          marker: "created",
          value: matchCreationFixture({ color: "white", fen: classic.initial }),
        },
      ],
    };
    const source = createMatchStateSource(workerEnv);
    await expect(source.createMatchRecords!(creation)).rejects.toThrow();
    expect(
      await readMatchStateRoutes(db, [
        { playerId: request.playerId, matchId: request.matchId },
      ]).then((rows) => rows[0]),
    ).toBeNull();
    expect(await admissions()).toEqual(before);
    freeze = false;
    await db
      .prepare(
        "UPDATE match_state_control SET state = 'active' WHERE singleton = 1",
      )
      .run();
    await source.createMatchRecords!(creation);
    expect(calls).toBe(2);
    expect(
      await readMatchStateRoutes(db, [
        { playerId: request.playerId, matchId: request.matchId },
      ]).then((rows) => rows[0]),
    ).toMatchObject({ kind: "durable", epoch: 2, inviteId: request.inviteId });
    expect(await admissions()).toEqual(before);
  });
});
