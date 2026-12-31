import {
  advanceRound,
  restoreRound,
} from "../cloud/workers/api/src/matchRound.ts";
import { countMoveHistory, prepareMoveBatch } from "@mons/shared/game-sessions";
import { inviteDocumentFixture } from "../cloud/workers/api/test/inviteDocumentFixture.ts";
import { canonicalMatch, required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import { setImmediate } from "node:timers/promises";
import { Game } from "mons-rules";
import { MoveDelivery } from "../src/connection/moveDelivery.ts";
import { submitMove } from "../cloud/workers/api/src/matchMove.ts";
import { planMatchMove } from "../cloud/workers/api/src/matchStateLogic.ts";

registerTypeScriptTestHooks();

const scope = {
  loginUid: "actor",
  playerId: "actor",
  inviteId: "abcdefghijk",
  matchId: "abcdefghijk",
};

function moveSequence() {
  const game = new Game();
  const initial = { fen: game.toFen(), flatMovesString: "" };
  const outputs = [];
  for (let step = 0; step < 4; step++) {
    let output;
    if (step === 2) output = game.takeback();
    else {
      /** @type {import("mons-rules").Input[]} */
      const inputs = [];
      for (let selection = 0; selection < 8; selection++) {
        const preview = game.preview(inputs);
        if (preview.kind === "complete") {
          output = game.play(inputs);
          break;
        }
        /** @type {import("mons-rules").Input | undefined} */
        const input =
          preview.kind === "awaiting-start"
            ? { kind: "position", position: required(preview.positions[0]) }
            : preview.kind === "awaiting-input"
              ? preview.options[0]?.input
              : undefined;
        assert.ok(input);
        inputs.push(input);
      }
    }
    assert.equal(output?.kind, "complete");
    outputs.push({ moveFen: output.inputFen, fen: game.toFen() });
  }
  assert.equal(required(outputs[1]).fen, required(outputs[3]).fen);
  assert.equal(required(outputs[2]).moveFen, "z");
  return { initial, outputs, finalFen: game.toFen() };
}

function harness() {
  const sequence = moveSequence();
  /** @type {import("../cloud/workers/api/src/matchRecordCodec.ts").MatchDocument} */
  let stored = {
    ...canonicalMatch(sequence.initial),
    sessionCreation: null,
    reaction: null,
  };
  const { round } = restoreRound([
    { uid: scope.playerId, match: stored },
    { uid: "opponent", match: { ...stored, color: "black" } },
  ]);
  let revision = 0;
  /** @type {Map<string, string>} */
  const records = new Map();
  /** @type {import("../src/connection/moveDelivery.ts").MoveDeliveryStorage} */
  const storage = {
    getItem: (key) => records.get(key) ?? null,
    setItem: (key, value) => records.set(key, value),
    removeItem: (key) => records.delete(key),
  };
  /** @type {Parameters<typeof submitMove>[2]} */
  const repository = {
    readInviteMetadata: async (inviteId, signal) => {
      assert.equal(inviteId, scope.inviteId);
      required(signal).throwIfAborted();
      return inviteDocumentFixture({
        hostId: scope.playerId,
        guestId: "opponent",
        hostRematches: { state: "open", indices: [] },
        guestRematches: { state: "open", indices: [] },
      });
    },
    readProfileOwnershipSnapshot: () => {
      throw new Error("Unexpected linked identity lookup");
    },
  };
  /** @param {import("@mons/shared/game-sessions").MoveBatch} request */
  const service = async (request) =>
    submitMove(
      { uid: scope.loginUid },
      await required(prepareMoveBatch(request)).command(),
      repository,
      {
        submitCanonical: async (input) => {
          const decision = planMatchMove(stored, input);
          if (decision.outcome === "append") {
            stored = advanceRound(
              round,
              input.playerId,
              decision.actions,
            ).value;
            revision++;
          }
          return {
            ok: true,
            inviteId: input.inviteId,
            matchId: input.matchId,
            actorUid: input.playerId,
            ...(decision.outcome === "superseded"
              ? {
                  outcome: decision.outcome,
                  fen: stored.fen,
                  flatMovesString: stored.flatMovesString,
                }
              : {
                  outcome:
                    decision.outcome === "append"
                      ? "applied"
                      : decision.outcome,
                }),
          };
        },
      },
    );
  function delivery() {
    /** @type {Array<{request: import("@mons/shared/game-sessions").MoveBatch, resolve: (value: Awaited<ReturnType<typeof submitMove>>) => void, reject: (error: Error) => void}>} */
    const requests = [];
    /** @type {Array<{error: Error, kind: "storage" | "paused" | "conflict"}>} */
    const failures = [];
    /** @type {boolean[]} */
    const advances = [];
    const outbox = new MoveDelivery(
      scope,
      { ...stored },
      {
        storage,
        isAuthorized: () => true,
        isOnline: () => true,
        submit: (request, { signal }) =>
          new Promise((resolve, reject) => {
            const cancel = () => reject(new Error("request-aborted"));
            signal.addEventListener("abort", cancel, { once: true });
            requests.push({
              request,
              resolve: (value) => {
                signal.removeEventListener("abort", cancel);
                resolve(value);
              },
              reject,
            });
          }),
        read: async () => ({
          fen: stored.fen,
          flatMovesString: stored.flatMovesString,
        }),
        onError: (error, kind) => failures.push({ error, kind }),
        onRemoteAdvance: () => advances.push(true),
      },
    );
    return { outbox, requests, failures, advances };
  }
  return {
    ...sequence,
    records,
    delivery,
    service,
    stored: () => stored,
    writes: () => revision,
  };
}

const settled = async () => {
  await setImmediate();
  await setImmediate();
};

/** @param {MoveDelivery} outbox @param {ReturnType<typeof moveSequence>["outputs"]} outputs */
function enqueueSequence(outbox, outputs) {
  for (const output of outputs) outbox.enqueue(output.moveFen, output.fen);
}

/** @param {ReturnType<typeof harness>} h */
function assertFinalGame(h) {
  const replay = new Game();
  const history = h.stored().flatMovesString;
  for (const action of history.split("-"))
    assert.equal(replay.playFen(action).kind, "complete");
  assert.equal(replay.toFen(), h.finalFen);
  assert.equal(h.stored().fen, h.finalFen);
  assert.deepEqual(h.stored().timer, { state: "idle" });
  assert.equal(h.stored().schemaVersion, 1);
  assert.deepEqual(
    history.split("-"),
    h.outputs.map((output) => output.moveFen),
  );
}

test("actual outbox and API recover missing predecessors and ignore a stale superseded response", async () => {
  const h = harness();
  const client = h.delivery();
  try {
    enqueueSequence(client.outbox, h.outputs);
    const completed = client.outbox.flush();
    await settled();
    assert.equal(client.requests.length, 2);
    const first = required(client.requests[0]);
    const second = required(client.requests[1]);
    second.resolve(await h.service(second.request));
    await settled();
    assert.equal(client.requests.length, 3);
    assert.equal(client.outbox.hasPendingMoves, true);
    const staleSuperseded = await h.service(first.request);
    assert.equal(staleSuperseded.outcome, "superseded");
    const latest = required(client.requests[2]);
    latest.resolve(await h.service(latest.request));
    await completed;
    first.resolve(staleSuperseded);
    await settled();
    assert.equal(client.failures.length, 0);
    assert.equal(client.outbox.hasPendingMoves, false);
    assert.equal(client.outbox.isConflicted, false);
    assert.equal(h.records.size, 0);
    assert.equal(h.writes(), 2);
    assertFinalGame(h);
  } finally {
    client.outbox.pause();
  }
});

test("a second tab's takeback reaches a board that cancelled its first request", async (t) => {
  const h = harness();
  const a = h.delivery();
  t.after(() => a.outbox.pause());
  enqueueSequence(a.outbox, h.outputs.slice(0, 2));
  const displayed = a.outbox.latest;
  const first = required(a.requests[0]);
  const second = required(a.requests[1]);
  second.resolve(await h.service(second.request));
  await a.outbox.flush();
  assert.equal(a.outbox.acceptLiveAdvance(displayed, h.stored()), false);

  const b = h.delivery();
  t.after(() => b.outbox.pause());
  enqueueSequence(b.outbox, h.outputs.slice(2, 3));
  const takeback = required(b.requests[0]);
  takeback.resolve(await h.service(takeback.request));
  await b.outbox.flush();
  const delayed = await h.service(first.request);
  assert.equal(delayed.outcome, "superseded");
  first.resolve(delayed);
  await settled();
  assert.deepEqual(a.outbox.latest, displayed);
  assert.equal(a.outbox.acceptLiveAdvance(displayed, h.stored()), true);
  assert.deepEqual(a.outbox.latest, b.outbox.latest);
  assert.equal(
    a.outbox.latest.flatMovesString,
    displayed.flatMovesString + "-z",
  );
  assert.equal(a.outbox.latest.fen, required(h.outputs[2]).fen);
  assert.deepEqual(a.advances, []);

  enqueueSequence(a.outbox, h.outputs.slice(3));
  const next = required(a.requests[2]);
  assert.equal(
    next.request.confirmed.flatMovesString,
    h.stored().flatMovesString,
  );
  next.resolve(await h.service(next.request));
  await a.outbox.flush();
  assertFinalGame(h);
  assert.deepEqual(a.failures, []);
  assert.equal(h.records.size, 0);
});

test("reload after a committed response is lost resumes the remaining move and takeback suffix", async () => {
  const h = harness();
  const firstClient = h.delivery();
  let secondClient;
  try {
    enqueueSequence(firstClient.outbox, h.outputs);
    await settled();
    await h.service(required(firstClient.requests[1]).request);
    assert.equal(h.records.size, 1);
    firstClient.outbox.pause();
    await settled();
    secondClient = h.delivery();
    const optimistic = secondClient.outbox.reconcile(h.stored());
    assert.equal(optimistic.fen, h.finalFen);
    assert.equal(optimistic.flatMovesString.split("-").length, 4);
    const completed = secondClient.outbox.flush();
    await settled();
    assert.equal(secondClient.requests.length, 1);
    const resumed = required(secondClient.requests[0]);
    assert.equal(
      countMoveHistory(resumed.request.confirmed.flatMovesString),
      2,
    );
    resumed.resolve(await h.service(resumed.request));
    await completed;
    assert.equal(secondClient.failures.length, 0);
    assert.equal(h.records.size, 0);
    assert.equal(h.writes(), 2);
    assertFinalGame(h);
  } finally {
    firstClient.outbox.pause();
    secondClient?.outbox.pause();
  }
});
