import { decodeMoveLog } from "../src/matchRoundStorage.ts";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { Game, GameVariant } from "mons-rules/rules";
import { compactMove, type MoveCommand } from "@mons/shared/game-sessions";
import {
  canonicalScoreMatchPair,
  manaTurn,
} from "../../../../test/fixtures/completedMatchPair.mjs";
import { MatchStateStore } from "../src/matchStateStore.ts";
import { matchDocumentFixture } from "../test/matchRecordFixture.ts";
import {
  evictCanonicalMatchRoom,
  runInCanonicalMatchWriterFixture as withWriter,
} from "./canonicalMatchTestFixture.ts";
import { classic, opening } from "./roundFixture.ts";

function fixture(variant: GameVariant = "Classic") {
  const inviteId = "round-" + crypto.randomUUID();
  const room = env.INVITE_REACTIONS.getByName(inviteId);
  const key = { inviteId, matchId: inviteId };
  const target = { ...key, epoch: 1, playerId: "white", opponentId: "black" };
  const { initial, first, second, both } = opening(
    new Game({ variant }).toFen(),
  );
  const records = (["white", "black"] as const).map((color) => ({
    matchId: inviteId,
    playerId: color,
    marker: "creation-" + color,
    value: matchDocumentFixture({ color, gameVariant: variant, fen: initial }),
  }));
  const create = (store: MatchStateStore) =>
    store.createRecords({ ...target, records });
  const move = {
    ...key,
    playerId: "white",
    gameVariant: variant,
    previousFlatMovesString: "",
    flatMovesString: first.input,
    fen: first.fen,
  };
  const bothMoves = {
    ...move,
    flatMovesString: both,
    fen: second.fen,
    previousStates: [
      { moveCount: 0, fen: initial },
      { moveCount: 1, fen: first.fen },
    ],
  };
  const log = (storage: DurableObjectStorage) => {
    const row = storage.sql
      .exec<{
        revision: number;
        move_log: string | null;
        turn_fen: string | null;
      }>(
        "SELECT revision, move_log, turn_fen FROM match_state_revisions_canonical WHERE match_id = ?",
        inviteId,
      )
      .one();
    return { ...row, move_log: row.move_log && decodeMoveLog(row.move_log) };
  };
  return {
    room,
    target,
    create,
    records,
    move,
    bothMoves,
    log,
    initial,
    first,
    second,
  };
}

it("checks every new input, seat, variant and claimed position before committing any part of a batch", async () => {
  const { room, target, create, move, bothMoves, log, initial, first, second } =
    fixture();
  const firstCommand = await compactMove(move, initial);
  const command = await compactMove(bothMoves, initial);
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, {});
    await create(store);
    const before = store.readPair(target);
    const publish = vi.fn();
    const submit = (change: Partial<MoveCommand>) =>
      store.move(
        {
          ...command,
          ...change,
          epoch: 1,
          opponentId: change.playerId === "black" ? "white" : "black",
        },
        publish,
      );
    for (const change of [
      { playerId: "black" },
      { actions: [["z", initial]] },
      { actions: [["l9,4;l8,5", second.fen]] },
      { actions: [[first.input, second.fen]] },
      {
        actions: [
          [first.input, initial],
          [second.input, second.fen],
        ],
      },
      {
        actions: [
          [first.input, first.fen],
          ["bad", second.fen],
        ],
      },
      { actions: [["l10,5;l9,04", first.fen]] },
      {
        actions: [
          [first.input, first.fen],
          ["z", initial],
          ["z", initial],
        ],
      },
    ] satisfies Partial<MoveCommand>[]) {
      await expect(submit(change)).rejects.toMatchObject({
        status: 409,
        code: "failed-precondition",
        message: "match-move-illegal",
      });
    }
    await expect(submit({ gameVariant: "SwappedManaRows" })).rejects.toThrow(
      "game-variant-conflict",
    );
    await expect(
      store.move(
        {
          ...bothMoves,
          epoch: 1,
          opponentId: "black",
          previousStates: [
            { moveCount: 0, fen: initial },
            { moveCount: 1, fen: second.fen },
          ],
        },
        publish,
      ),
    ).rejects.toThrow("match-move-illegal");
    expect(store.readPair(target)).toEqual(before);
    expect(log(storage)).toEqual({
      revision: 1,
      move_log: null,
      turn_fen: null,
    });
    expect(store.completions.nextAt()).toBeNull();
    expect(await storage.getAlarm()).toBeNull();
    expect(publish).not.toHaveBeenCalled();

    await expect(
      store.move({ ...firstCommand, epoch: 1, opponentId: null }, publish),
    ).rejects.toThrow("match-move-unpaired");
    expect((await submit(firstCommand)).outcome).toBe("applied");
    await expect(
      submit({
        actions: [
          [first.input, first.fen],
          [second.input, initial],
        ],
      }),
    ).rejects.toThrow("match-move-illegal");
    expect(store.readPair(target).playerMatch?.fen).toBe(first.fen);
    expect((await submit(command)).outcome).toBe("applied");
    expect((await submit(firstCommand)).outcome).toBe("superseded");
    expect(
      (
        await store.move(
          { ...firstCommand, epoch: 1, opponentId: null },
          publish,
        )
      ).outcome,
    ).toBe("superseded");
    expect(
      (await store.move({ ...command, epoch: 1, opponentId: null }, publish))
        .outcome,
    ).toBe("already-applied");
    expect((await submit(command)).outcome).toBe("already-applied");
    expect(log(storage)).toEqual({
      revision: 3,
      move_log: first.input + "-" + second.input,
      turn_fen: initial,
    });
    expect(publish).toHaveBeenCalledTimes(2);
  });
});

it("only extends the admitted pair, including after an eviction or an opponent change", async () => {
  const { room, target, create, move, bothMoves, log, initial } = fixture();
  const opening = await compactMove(move, initial);
  const next = await compactMove(bothMoves, initial);
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, {});
    await create(store);
    const before = store.readPair(target);
    const publish = vi.fn();
    await expect(
      Reflect.apply(store.move, store, [{ ...opening, epoch: 1 }, publish]),
    ).rejects.toMatchObject({ status: 503, code: "unavailable" });
    const wrong = { epoch: 1, opponentId: "other-guest" };
    await expect(store.move({ ...opening, ...wrong }, publish)).rejects.toThrow(
      "match-invalid",
    );
    expect(store.readPair(target)).toEqual(before);
    await store.move({ ...opening, ...target }, publish);
    const after = store.readPair(target);
    const head = log(storage);
    for (const current of [store, new MatchStateStore(storage, {})]) {
      await expect(
        current.move({ ...next, ...wrong }, publish),
      ).rejects.toThrow("match-invalid");
      expect(current.readPair(target)).toEqual(after);
      expect(log(storage)).toEqual(head);
    }
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await store.move({ ...next, ...target }, publish)).outcome).toBe(
      "applied",
    );
  });
});

it("rejects a batch that crosses turns, even with a legal opponent move and exact FEN", async () => {
  const { room, target, create, move, log, initial } = fixture();
  const { guestMatch: white, hostMatch: black } = manaTurn(4);
  const opening = {
    ...move,
    flatMovesString: white.flatMovesString,
    fen: white.fen,
    epoch: 1,
    opponentId: "black",
  };
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, {});
    await create(store);
    await expect(
      store.move({
        ...opening,
        flatMovesString: white.flatMovesString + "-" + black.flatMovesString,
        fen: black.fen,
      }),
    ).rejects.toThrow("match-move-illegal");
    expect(store.readPair(target).revision).toBe(1);
    await store.move(opening);
    const turn = log(storage);
    expect(turn.turn_fen).toBe(white.fen);
    expect((await store.move(opening)).outcome).toBe("already-applied");
    await expect(
      store.move({
        ...opening,
        previousFlatMovesString: white.flatMovesString,
        flatMovesString: white.flatMovesString + "-z",
        fen: initial,
      }),
    ).rejects.toThrow("match-move-illegal");
    expect(log(storage)).toEqual(turn);
    const { timer } = await store.startTimer(target);
    expect(timer.turnNumber).toBe(2);
    expect(log(storage)).toEqual({ ...turn, revision: 3 });
  });
  await evictCanonicalMatchRoom(room);
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, {});
    const command = await compactMove(
      {
        ...move,
        playerId: "black",
        flatMovesString: black.flatMovesString,
        fen: black.fen,
      },
      initial,
    );
    await store.move({ ...command, epoch: 1, opponentId: "white" });
    const state = log(storage);
    expect(state.move_log).toBe(
      white.flatMovesString + "|" + black.flatMovesString,
    );
    expect(state.turn_fen).toBe(white.fen);
    expect(store.readPair(target).opponentMatch?.fen).toBe(black.fen);
    const undo = await compactMove(
      {
        ...move,
        playerId: "black",
        previousFlatMovesString: black.flatMovesString,
        flatMovesString: black.flatMovesString + "-z",
        fen: white.fen,
      },
      black.fen,
    );
    await new MatchStateStore(storage, {}).move({
      ...undo,
      epoch: 1,
      opponentId: "white",
    });
    expect(log(storage)).toEqual({
      ...state,
      revision: 5,
      move_log: state.move_log + "-z",
    });
  });
});

it("resumes the effective undo stack after eviction in every variant", async () => {
  for (const variant of Object.values(GameVariant)) {
    const { room, target, create, move, bothMoves, log, initial, first } =
      fixture(variant);
    const command = await compactMove(bothMoves, initial);
    await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, {});
      await create(store);
      await store.move({ ...command, epoch: 1, opponentId: "black" });
      const afterUndo = bothMoves.flatMovesString + "-z";
      await store.move({
        ...move,
        epoch: 1,
        opponentId: "black",
        previousFlatMovesString: bothMoves.flatMovesString,
        flatMovesString: afterUndo,
      });
    });
    await evictCanonicalMatchRoom(room);
    await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, {});
      const history = bothMoves.flatMovesString + "-z";
      await store.move({
        ...move,
        epoch: 1,
        opponentId: "black",
        previousFlatMovesString: history,
        flatMovesString: history + "-z",
        fen: initial,
      });
      expect(store.readPair(target).playerMatch).toMatchObject({
        fen: initial,
        flatMovesString: history + "-z",
      });
      expect(log(storage).move_log).toBe(
        first.input + "-" + classic.second.input + "-z-z",
      );
      await expect(
        store.move({
          ...move,
          epoch: 1,
          opponentId: "black",
          previousFlatMovesString: history + "-z",
          flatMovesString: history + "-z-z",
          fen: initial,
        }),
      ).rejects.toThrow("match-move-illegal");
    });
  }
});

it.each([0, 1])(
  "imports a legacy round at revision %i once and rejects mismatched projections or checkpoints",
  async (revision) => {
    const {
      room,
      target,
      create,
      records,
      move,
      bothMoves,
      log,
      initial,
      first,
      second,
    } = fixture();
    records[0]!.value.flatMovesString = first.input;
    records[0]!.value.fen = first.fen;
    await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, {});
      await create(store);
      if (!revision)
        storage.sql.exec(
          "DELETE FROM match_state_revisions_canonical WHERE match_id = ?",
          target.matchId,
        );
      const before = store.readPair(target);
      expect(before.revision).toBe(revision);
      expect((await store.move({ ...move, ...target })).outcome).toBe(
        "already-applied",
      );
      await expect(
        store.move({ ...bothMoves, ...target, fen: initial }),
      ).rejects.toThrow("match-move-illegal");
      expect(store.readPair(target)).toEqual(before);
      const command = await compactMove(bothMoves, initial);
      await store.move({ ...command, epoch: 1, opponentId: "black" });
      const expected = log(storage);
      expect(expected.revision).toBe(revision + 1);
      expect(expected.move_log).toBe(first.input + "-" + second.input);
      const next = {
        ...bothMoves,
        previousFlatMovesString: bothMoves.flatMovesString,
        flatMovesString: bothMoves.flatMovesString + "-z",
        fen: first.fen,
        previousStates: [{ moveCount: 2, fen: second.fen }],
        epoch: 1,
        opponentId: "black",
      };
      for (const [moves, fen] of [
        [expected.move_log, second.fen],
        ["b" + first.input, initial],
        [null, initial],
        [expected.move_log, null],
      ] as const) {
        storage.sql.exec(
          "UPDATE match_state_revisions_canonical SET move_log = ?, turn_fen = ? WHERE match_id = ?",
          moves,
          fen,
          target.matchId,
        );
        await expect(
          new MatchStateStore(storage, {}).move(next),
        ).rejects.toThrow("match-invalid");
        expect(store.readPair(target).revision).toBe(expected.revision);
      }
    });
  },
);

it("a failed write cannot leak speculative engine state into a retry", async () => {
  const { room, target, create, move, bothMoves, log, initial, first, second } =
    fixture();
  await withWriter(room, async (_, { storage }) => {
    let fail = false;
    const store = new MatchStateStore(storage, {
      recordTimerWriterOutcome() {
        if (fail) throw new Error("injected-rollback");
      },
    });
    await create(store);
    await store.move({ ...move, epoch: 1, opponentId: "black" });
    const before = log(storage);
    const command = {
      ...(await compactMove(bothMoves, initial)),
      epoch: 1,
      opponentId: "black",
    };
    fail = true;
    await expect(store.move(command)).rejects.toThrow("injected-rollback");
    expect(log(storage)).toEqual(before);
    expect(store.readPair(target).playerMatch?.fen).toBe(first.fen);
    fail = false;
    expect((await store.move(command)).outcome).toBe("applied");
    expect(store.readPair(target).playerMatch?.fen).toBe(second.fen);
  });
});

it("reuses the verified position for a live timer and drops it after another writer advances the revision", async () => {
  const { room, create, target, move, first, initial, log } = fixture();
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, {});
    await create(store);
    await store.move({ ...move, epoch: 1, opponentId: "black" });
    const timerTarget = { ...target, playerId: "black", opponentId: "white" };
    const plays = vi.spyOn(Game.prototype, "playFen");
    try {
      const { timer } = await store.startTimer(timerTarget);
      expect(timer.turnNumber).toBe(1);
      expect(plays).not.toHaveBeenCalled();
      const external = new MatchStateStore(storage, {});
      const undo = {
        ...move,
        previousFlatMovesString: first.input,
        flatMovesString: first.input + "-z",
        fen: initial,
        epoch: 1,
        opponentId: "black",
      };
      await external.move(undo);
      expect((await store.move(undo)).outcome).toBe("already-applied");
      const repeated = {
        ...move,
        previousFlatMovesString: undo.flatMovesString,
        flatMovesString: undo.flatMovesString + "-" + first.input,
        epoch: 1,
        opponentId: "black",
      };
      await store.move(repeated);
      expect(log(storage)).toEqual({
        revision: 5,
        move_log: repeated.flatMovesString,
        turn_fen: initial,
      });
      expect(store.readPair(timerTarget).playerMatch?.timer).toEqual(timer);
      const resume = new MatchStateStore(storage, {
        now: () => timer.deadlineAtMs,
      });
      plays.mockClear();
      expect(await resume.claimTimer(timerTarget)).toEqual({ ok: true });
      expect(plays).toHaveBeenCalledTimes(1);
      expect(plays).toHaveBeenCalledWith(first.input);
      await storage.deleteAlarm();
    } finally {
      plays.mockRestore();
    }
  });
});

it("rejects actions after a score in the same request without publishing a partial win", async () => {
  const { room, target, records, create, log } = fixture();
  const { hostMatch, guestMatch } = canonicalScoreMatchPair({
    completed: false,
  });
  records[0]!.value = matchDocumentFixture(hostMatch);
  records[1]!.value = matchDocumentFixture(guestMatch);
  const end = canonicalScoreMatchPair().guestMatch;
  const goal = await compactMove(
    {
      inviteId: target.inviteId,
      matchId: target.matchId,
      playerId: "black",
      previousFlatMovesString: guestMatch.flatMovesString,
      flatMovesString: end.flatMovesString,
      fen: end.fen,
    },
    guestMatch.fen,
  );
  await withWriter(room, async (_, { storage }) => {
    const store = new MatchStateStore(storage, {});
    await create(store);
    const before = store.readPair(target);
    const publish = vi.fn();
    await expect(
      store.move(
        {
          ...goal,
          epoch: 1,
          opponentId: "white",
          actions: [...goal.actions, ["z", guestMatch.fen]],
        },
        publish,
      ),
    ).rejects.toThrow("match-move-illegal");
    expect(store.readPair(target)).toEqual(before);
    expect(log(storage).move_log).toBeNull();
    expect(publish).not.toHaveBeenCalled();
    expect(store.completions.has(target.matchId)).toBe(false);
    expect(
      (await store.move({ ...goal, epoch: 1, opponentId: "white" }, publish))
        .outcome,
    ).toBe("applied");
    expect(store.completions.has(target.matchId)).toBe(true);
    expect(publish).toHaveBeenCalledOnce();
    await storage.deleteAlarm();
  });
});

it.each(["Classic", "SwappedManaRows"] as const)(
  "adopts a %s legacy game whose labels and join snapshot are stale, preserving timer eligibility after a takeback",
  async (variant) => {
    const {
      room,
      target,
      create,
      records,
      move,
      initial,
      first,
      second,
      log,
      bothMoves,
    } = fixture(variant);
    const white = records[0]!.value;
    const black = records[1]!.value;
    Object.assign(white, {
      version: 1,
      gameVariant: "legacy",
      flatMovesString: bothMoves.flatMovesString,
      fen: second.fen,
    });
    Object.assign(black, {
      version: 1,
      gameVariant: "Classic",
      fen: first.fen,
    });
    const clock = 2_000_000_000_000;
    const timerTarget = { ...target, playerId: "black", opponentId: "white" };
    const undo = {
      ...move,
      gameVariant: white.gameVariant,
      previousFlatMovesString: white.flatMovesString,
      flatMovesString: white.flatMovesString + "-z",
      fen: first.fen,
    };
    const firstUndo = {
      ...(await compactMove(undo, second.fen)),
      epoch: 1,
      opponentId: "black",
    };
    await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, { now: () => clock });
      await create(store);
      const original = store.readPair(target).opponentMatch;
      expect((await store.move(firstUndo)).outcome).toBe("applied");
      expect(store.readPair(target).opponentMatch).toEqual(original);
      expect(log(storage)).toMatchObject({
        move_log: undo.flatMovesString,
        turn_fen: initial,
      });
    });
    await evictCanonicalMatchRoom(room);
    const timer = await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, { now: () => clock });
      const secondUndo = {
        ...move,
        previousFlatMovesString: undo.flatMovesString,
        flatMovesString: undo.flatMovesString + "-z",
        fen: initial,
      };
      const command = {
        ...(await compactMove(secondUndo, first.fen)),
        epoch: 1,
        opponentId: "black",
      };
      expect((await store.move(command)).outcome).toBe("applied");
      expect((await store.move(firstUndo)).outcome).toBe("superseded");
      expect(store.readPair(target).playerMatch).toMatchObject({
        fen: initial,
        flatMovesString: secondUndo.flatMovesString,
        version: 1,
        gameVariant: "legacy",
      });
      expect(log(storage)).toEqual({
        revision: 3,
        move_log: secondUndo.flatMovesString,
        turn_fen: initial,
      });
      return (await store.startTimer(timerTarget)).timer;
    });
    await evictCanonicalMatchRoom(room);
    await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, {
        now: () => timer.deadlineAtMs,
      });
      expect((await store.startTimer(timerTarget)).timer).toEqual(timer);
      expect(await store.claimTimer(timerTarget)).toEqual({ ok: true });
      expect(store.readPair(target).opponentMatch?.timer.state).toBe(
        "finished",
      );
      await storage.deleteAlarm();
    });
  },
);

it.each(["different variant", "unseen board", "no exact position"])(
  "refuses to adopt a legacy pair with %s",
  async (problem) => {
    const {
      room,
      records,
      target,
      create,
      log,
      first,
      move,
      second,
      bothMoves,
    } = fixture();
    Object.assign(records[0]!.value, {
      flatMovesString: first.input,
      fen: first.fen,
    });
    records[1]!.value.fen =
      problem === "different variant"
        ? new Game({ variant: "InnerWedgeManaRows" }).toFen()
        : second.fen;
    if (problem === "no exact position") {
      records[0]!.value.fen = classic.initial;
      records[1]!.value.fen = classic.initial;
    }
    await withWriter(room, async (_, { storage }) => {
      const store = new MatchStateStore(storage, {});
      await create(store);
      const before = store.readPair(target);
      await expect(
        store.move({
          ...move,
          epoch: 1,
          opponentId: "black",
          previousFlatMovesString: first.input,
          flatMovesString: bothMoves.flatMovesString,
          fen: second.fen,
        }),
      ).rejects.toThrow("match-invalid");
      expect(store.readPair(target)).toEqual(before);
      expect(log(storage)).toEqual({
        revision: 1,
        turn_fen: null,
        move_log: null,
      });
    });
  },
);
