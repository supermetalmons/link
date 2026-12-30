import { Game as RulesGame } from "mons-rules/rules";
import { classic } from "./roundFixture.ts";
import { timerClaimFixture } from "../test/matchClaimFixture.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import {
  runInCanonicalMatchWriterFixture as runInDurableObject,
  uncheckedMatchStorageFixture,
} from "./canonicalMatchTestFixture.ts";
import { env } from "cloudflare:workers";
import { Game } from "mons-rules";
import { canonicalScoreMatchPair } from "../../../../test/fixtures/completedMatchPair.mjs";

import { afterEach, describe, expect, it, vi } from "vitest";
import { MatchStateStore } from "../src/matchStateStore.ts";
import type { MatchStateSyncReadRequest } from "../src/matchStateTypes.ts";

type SqlCall = {
  query: string;
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
};

function observedStore(storage: DurableObjectStorage) {
  const calls: SqlCall[] = [];
  const sql = new Proxy(storage.sql, {
    get(target, property) {
      if (property === "exec")
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          calls.push({ query, cursor });
          return cursor;
        };
      return Reflect.get(target, property, target);
    },
  });
  const measured = new Proxy(storage, {
    get(target, property) {
      if (property === "sql") return sql;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const store = new MatchStateStore(measured, {});
  calls.length = 0;
  return { store, calls, measured };
}

function fixture(
  work: (
    input: MatchStateSyncReadRequest,
    storage: DurableObjectStorage,
  ) => void | Promise<void>,
) {
  const inviteId = `sync-read-${crypto.randomUUID()}`;
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  return runInDurableObject(room, (_instance, state) => {
    return work(
      {
        inviteId,
        epoch: 1,
        matchId: inviteId,
        playerId: "host-login",
        opponentId: "guest-login",
      },
      state.storage,
    );
  });
}

function createPair(store: MatchStateStore, input: MatchStateSyncReadRequest) {
  return store.createRecords({
    ...input,
    records: [
      {
        matchId: input.matchId,
        playerId: input.playerId,
        marker: "host-created",
        value: matchDocumentFixture({
          color: "white",
          fen: classic.initial,
          flatMovesString: "",
        }),
      },
      {
        matchId: input.matchId,
        playerId: input.opponentId!,
        marker: "guest-created",
        value: matchDocumentFixture({
          color: "black",
          fen: classic.initial,
          flatMovesString: "",
        }),
      },
    ],
  });
}

afterEach(() => vi.restoreAllMocks());

describe("conditional canonical sync reads", () => {
  it.each(["warm", "cold"])(
    "validates a full scoring game with bounded replay and storage reads (%s)",
    async (mode) => {
      await fixture(async (input, storage) => {
        const { store, calls, measured } = observedStore(storage);
        const game = new Game();
        const players = { white: input.playerId, black: input.opponentId! };
        await store.createRecords({
          ...input,
          records: Object.entries(players).map(([color, playerId]) => ({
            playerId,
            matchId: input.matchId,
            marker: playerId,
            value: matchDocumentFixture({ color, fen: game.toFen() }),
          })),
        });
        const { hostMatch, guestMatch } = canonicalScoreMatchPair();
        const moves = {
          white: hostMatch.flatMovesString.split("-"),
          black: guestMatch.flatMovesString.split("-"),
        };
        const history = { white: "", black: "" };
        const count = moves.white.length + moves.black.length;
        const validate = vi.spyOn(RulesGame.prototype, "playFen");
        for (let index = 0; index < count; index++) {
          const undoDepth = Math.max(0, game.takebackFens.length - 1);
          const color = game.activeColor;
          const action = moves[color].shift()!;
          const previousFlatMovesString = history[color];
          history[color] = [previousFlatMovesString, action]
            .filter(Boolean)
            .join("-");
          expect(game.playFen(action).kind).toBe("complete");
          calls.length = 0;
          validate.mockClear();
          const active =
            mode === "warm" ? store : new MatchStateStore(measured, {});
          await active.move({
            inviteId: input.inviteId,
            matchId: input.matchId,
            epoch: input.epoch,
            playerId: players[color],
            opponentId: color === "white" ? players.black : players.white,
            previousFlatMovesString,
            flatMovesString: history[color],
            fen: game.toFen(),
          });
          const reads = calls.filter(
            ({ query }) =>
              query.startsWith("SELECT") &&
              query.includes("FROM match_state_records_canonical"),
          );
          const cold = index === 0 || mode === "cold";
          expect(reads).toHaveLength(cold ? 1 : 0);
          if (cold) expect(reads[0]!.cursor.rowsRead).toBe(2);
          expect(validate).toHaveBeenCalledTimes(1 + (cold ? undoDepth : 0));
          expect(store.completions.nextAt() !== null).toBe(index === count - 1);
        }
        expect(game.winner).toBe("black");
        await storage.deleteAlarm();
      });
    },
  );

  it("checks authority and revision without reading or parsing unchanged records", async () => {
    await fixture(async (input, storage) => {
      const { store, calls } = observedStore(storage);
      const created = await createPair(store, input);
      const claim = timerClaimFixture({ inviteId: input.inviteId });
      storage.sql.exec(
        "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?)",
        input.matchId,
        JSON.stringify(claim),
      );
      calls.length = 0;
      const pair = store.readPair(input);
      expect(pair).toEqual({
        ...input,
        revision: 1,
        playerMatch: created.records[0]!.value,
        opponentMatch: created.records[1]!.value,
        claim,
      });
      expect(calls).toHaveLength(3);
      expect(calls.map(({ cursor }) => cursor.rowsRead)).toEqual([1, 2, 2]);
      const payloads = new Set(
        storage.sql
          .exec<{ value_json: string }>(
            "SELECT value_json FROM match_state_records_canonical WHERE match_id = ?",
            input.matchId,
          )
          .toArray()
          .map(({ value_json }) => value_json),
      );
      const parse = vi.spyOn(JSON, "parse");
      calls.length = 0;
      expect(
        store.readSyncState({ ...input, knownRevision: pair.revision }),
      ).toEqual({
        status: "unchanged",
        epoch: input.epoch,
        revision: pair.revision,
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]!.query).toContain("FROM match_state_source_canonical");
      expect(calls[1]!.query).toContain("FROM match_state_revisions_canonical");
      expect(
        calls.reduce((total, call) => total + call.cursor.rowsRead, 0),
      ).toBe(2);
      expect(parse.mock.calls.some(([value]) => payloads.has(value))).toBe(
        false,
      );
      expect(
        calls.some(({ query }) => /match_state_(records|claims)/.test(query)),
      ).toBe(false);
    });
  });

  it("reads records synchronously when cold or changed and never loads claims", async () => {
    await fixture(async (input, storage) => {
      const { store, calls } = observedStore(storage);
      const created = await createPair(store, input);
      storage.sql.exec(
        "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?)",
        input.matchId,
        JSON.stringify(timerClaimFixture({ inviteId: input.inviteId })),
      );
      calls.length = 0;
      const cold = store.readSyncState(input);
      expect(cold).toEqual({
        status: "changed",
        epoch: input.epoch,
        revision: 1,
        playerMatch: created.records[0]!.value,
        opponentMatch: created.records[1]!.value,
      });
      expect(calls).toHaveLength(3);
      expect(calls.map(({ cursor }) => cursor.rowsRead)).toEqual([1, 1, 2]);
      expect(
        calls.filter(({ query }) =>
          query.includes("FROM match_state_records_canonical"),
        ),
      ).toHaveLength(1);
      expect(
        calls.some(({ query }) =>
          query.includes("match_state_claims_canonical"),
        ),
      ).toBe(false);
      storage.sql.exec(
        "DELETE FROM match_state_claims_canonical WHERE match_id = ?",
        input.matchId,
      );
      await store.move({
        inviteId: input.inviteId,
        epoch: input.epoch,
        matchId: input.matchId,
        playerId: input.playerId,
        opponentId: input.opponentId,
        previousFlatMovesString: "",
        flatMovesString: classic.first.input,
        fen: classic.first.fen,
      });
      calls.length = 0;
      expect(
        store.readSyncState({ ...input, knownRevision: cold.revision }),
      ).toMatchObject({
        status: "changed",
        revision: cold.revision + 1,
        playerMatch: { fen: classic.first.fen },
      });
      expect(calls).toHaveLength(3);
      expect(
        calls.some(({ query }) =>
          query.includes("match_state_claims_canonical"),
        ),
      ).toBe(false);
      calls.length = 0;
      expect(store.readSyncState({ ...input, opponentId: null })).toMatchObject(
        {
          status: "changed",
          opponentMatch: null,
        },
      );
      expect(calls).toHaveLength(3);
      expect(calls[2]!.cursor.rowsRead).toBe(1);
    });
  });

  it("matches requested players by ID, including missing or reversed players", async () => {
    await fixture(async (input, storage) => {
      const { store } = observedStore(storage);
      const { records } = await createPair(store, input);
      const host = records[0]!.value;
      const guest = records[1]!.value;
      for (const [playerId, opponentId, playerMatch, opponentMatch] of [
        [input.opponentId!, input.playerId, guest, host],
        ["missing", input.playerId, null, host],
        [input.playerId, "missing", host, null],
        [input.playerId, null, host, null],
      ] as const) {
        const target = { ...input, playerId, opponentId };
        const expected = { playerMatch, opponentMatch, revision: 1 };
        expect(store.readPair(target)).toEqual({
          ...target,
          ...expected,
          claim: null,
        });
        expect(store.readSyncState(target)).toEqual({
          ...expected,
          epoch: input.epoch,
          status: "changed",
        });
      }
    });
  });

  it("decodes only requested records and reads claims only on full pair reads", async () => {
    await fixture(async (input, storage) => {
      const { store } = observedStore(storage);
      await createPair(store, input);
      uncheckedMatchStorageFixture(storage, "records");
      uncheckedMatchStorageFixture(storage, "claims");
      storage.sql.exec(
        "INSERT INTO match_state_records_canonical(match_id, player_id, value_json) VALUES (?, 'other', '{}')",
        input.matchId,
      );
      expect(store.readPair(input).opponentMatch).toMatchObject({
        color: "black",
      });
      const invalid = { ...input, opponentId: "other" };
      expect(() => store.readPair(invalid)).toThrow(
        "match-state-invalid-record",
      );
      expect(() => store.readSyncState(invalid)).toThrow(
        "match-state-invalid-record",
      );
      storage.sql.exec(
        "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, '{}')",
        input.matchId,
      );
      expect(() => store.readPair(input)).toThrow("match-state-invalid-claim");
      expect(store.readSyncState(input)).toMatchObject({ status: "changed" });
    });
  });

  it("supports retained revision-zero and missing records without treating cold reads as unchanged", async () => {
    await fixture(async (input, storage) => {
      const { store } = observedStore(storage);
      await createPair(store, input);
      storage.sql.exec(
        "DELETE FROM match_state_revisions_canonical WHERE match_id = ?",
        input.matchId,
      );
      const claim = timerClaimFixture({
        inviteId: input.inviteId,
        status: "pending",
      });
      storage.sql.exec(
        "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?)",
        input.matchId,
        JSON.stringify(claim),
      );
      expect(store.readPair(input)).toMatchObject({
        revision: 0,
        claim,
        playerMatch: { fen: classic.initial },
      });
      expect(store.readSyncState(input)).toMatchObject({
        status: "changed",
        revision: 0,
        playerMatch: { fen: classic.initial },
      });
      expect(store.readSyncState({ ...input, knownRevision: 0 })).toEqual({
        status: "unchanged",
        epoch: input.epoch,
        revision: 0,
      });
      expect(
        store.readSyncState({ ...input, matchId: `${input.matchId}1` }),
      ).toEqual({
        status: "changed",
        epoch: input.epoch,
        revision: 0,
        playerMatch: null,
        opponentMatch: null,
      });
    });
  });

  it("validates authority and targets before accepting a matching revision", async () => {
    await fixture(async (input, storage) => {
      const { store, calls } = observedStore(storage);
      await createPair(store, input);
      const known = { ...input, knownRevision: store.readPair(input).revision };
      const invalid = [
        { epoch: input.epoch + 1 },
        { inviteId: "different-invite" },
        { matchId: "different-invite" },
        { playerId: "bad/player" },
        { opponentId: input.playerId },
        { opponentId: "bad/opponent" },
      ];
      for (const changes of invalid) {
        calls.length = 0;
        expect(() => store.readSyncState({ ...known, ...changes })).toThrow();
        expect(() => store.readPair({ ...input, ...changes })).toThrow();
        expect(
          calls.some(({ query }) =>
            /match_state_(records|claims|revisions)/.test(query),
          ),
        ).toBe(false);
      }
      storage.sql.exec(
        "UPDATE match_state_source_canonical SET active_epoch = NULL, staged_epoch = 2, import_id = 'staged', digest = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' WHERE singleton = 1",
      );
      calls.length = 0;
      expect(() => store.readSyncState(known)).toThrow(
        "match-state-authority-unavailable",
      );
      expect(calls).toHaveLength(1);
    });
  });

  it("rejects invalid revision hints before any storage reads", async () => {
    await fixture(async (input, storage) => {
      const { store, calls } = observedStore(storage);
      for (const knownRevision of [
        -1,
        0.5,
        NaN,
        Infinity,
        Number.MAX_SAFE_INTEGER + 1,
        null,
        "1",
      ]) {
        expect(() =>
          store.readSyncState({
            ...input,
            knownRevision,
          } as MatchStateSyncReadRequest),
        ).toThrow("match-state-invalid-revision");
        expect(calls).toHaveLength(0);
      }
    });
  });
});
