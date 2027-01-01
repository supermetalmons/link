import assert from "node:assert/strict";
import test from "node:test";
import { Game } from "mons-rules";
import { moveBatchHistory } from "@mons/shared/game-sessions";
import { moveDeliveryStorageKey } from "../src/connection/moveDelivery.ts";
import {
  harness,
  match,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";
import { required } from "./fixtures/canonicalData.mjs";
import { whiteOpening } from "./support/matchScenarios.ts";
import { orders } from "./support/recoveryOrders.ts";

const first = "l10,5;l9,4";
const opening = whiteOpening([first]);

/** @param {string} guestId @param {number} revision */
async function savedOpening(guestId, revision) {
  const h = harness({ initial: response(snapshot({ guestId, revision })) });
  h.setOnline(false);
  await h.connect();
  h.matchClient.sendMove(first, opening.fen, "invite");
  const records = new Map(h.records);
  h.authChange(null);
  h.instance.detachFromMatchSession();
  return records;
}

/** @param {ReturnType<typeof harness>} h @param {string} inviteId @param {number} revision */
async function settleOpening(h, inviteId, revision) {
  h.instance.connectToGame("login", inviteId, false);
  await settle();
  h.matchClient.sendMove(first, opening.fen, inviteId);
  await settle();
  const channel = required(h.events.matches.at(-1)).options;
  const pair = required(channel.initialSnapshot);
  channel.onSnapshot({
    ...pair,
    revision,
    guestMatch: { ...required(pair.guestMatch), status: "surrendered" },
  });
  await settle();
  assert.equal(h.board()?.verifiedResult?.revision, revision);
  h.instance.detachFromMatchSession();
  await settle();
}

for (const leave of [false, true]) {
  for (const events of orders(["rejection", "storage", "replacement"])) {
    test(`a rejection against an earlier guest preserves the replacement guest's saved opening on ${leave ? "return" : "reconnect"} (${events.join(", ")})`, async (t) => {
      const saved = await savedOpening("replacement", 9);
      const records = new Map(saved);
      const h = harness({
        initial: response(snapshot({ revision: 2 })),
        records,
        submitMove: async ({ inviteId, matchId, playerId }) => ({
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        }),
      });
      const restore = h.blockStorage("missing");
      t.after(() => {
        h.authChange(null);
        h.instance.detachFromMatchSession();
      });
      const submit = t.mock.method(h.services, "submitMoveViaApi");
      const reply = Promise.withResolvers();
      submit.mock.mockImplementationOnce(async () => {
        await reply.promise;
        throw Object.assign(new Error("match-invalid"), {
          code: "failed-precondition",
        });
      });
      h.instance.connectToGame("login", "invite", false);
      await settle();
      h.matchClient.sendMove(first, opening.fen, "invite");
      await settle();
      assert.equal(submit.mock.callCount(), 1);
      let readable = false;
      let replaced = false;
      for (const event of events) {
        if (event === "rejection") reply.resolve(undefined);
        if (event === "storage") {
          readable = true;
          restore();
          h.wake();
        }
        if (event === "replacement") {
          if (leave) {
            h.instance.detachFromMatchSession();
            await settle();
          }
          replaced = true;
          h.setResponse(
            response(snapshot({ guestId: "replacement", revision: 10 })),
          );
          h.instance.connectToGame("login", "invite", false);
        }
        await settle();
        assert.equal(
          submit.mock.callCount(),
          readable && replaced ? 2 : 1,
          event,
        );
        if (!readable || !replaced) assert.deepEqual(records, saved, event);
      }
      h.wake();
      await settle();
      assert.equal(submit.mock.callCount(), 2);
      assert.equal(h.currentMatch()?.flatMovesString, first);
      assert.equal(
        [...records.keys()].some((key) => key.endsWith(":conflict")),
        false,
      );
    });
  }
}

for (const outage of ["unreadable storage", "write quota"]) {
  test(`settled games release their deliveries during ${outage} and save recent finishes on wake`, async (t) => {
    const h = harness({
      wagers: {},
      submitMove: async () => new Promise(() => {}),
    });
    const storage = h.storage;
    const { setItem } = storage;
    if (outage === "write quota")
      storage.setItem = () => {
        throw new Error("quota exceeded");
      };
    const restore =
      outage === "unreadable storage"
        ? h.blockStorage("missing")
        : () => {
            storage.setItem = setItem;
          };
    t.after(() => {
      h.authChange(null);
      h.instance.detachFromMatchSession();
    });
    const submit = t.mock.method(h.services, "submitMoveViaApi");
    const read = t.mock.method(h.services, "readMatchSyncViaApi");
    for (let i = 0; i < 100; i++) {
      const inviteId =
        "game" + String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));
      h.setResponse(response(snapshot({ inviteId })));
      await settleOpening(h, inviteId, 2);
      assert.equal(h.writes.counts().moves, 0);
      assert.ok(h.writes.counts().recent <= 8);
    }
    const scope = required(h.events.deliveries.at(-1)).scope;
    const deliveries = h.events.deliveries.length;
    h.wake();
    await settle();
    assert.equal(h.events.deliveries.length, deliveries);
    restore();
    const writes = t.mock.method(storage, "setItem");
    h.wake();
    await settle();
    const count = writes.mock.callCount();
    assert.ok(count <= 16);
    h.wake();
    await settle();
    assert.equal(writes.mock.callCount(), count);
    const record = JSON.parse(
      required(h.records.get(moveDeliveryStorageKey(scope))),
    );
    assert.equal(record.finished, true);
    assert.deepEqual(record.pending, []);
    assert.equal(h.writes.counts().moves, 0);
    assert.equal(submit.mock.callCount(), 100);
    assert.equal(read.mock.callCount(), 0);
  });
}

for (const source of ["earlier", "newer", "replacement guest"]) {
  test(`saving a detached finish respects the ${source} move journal`, async (t) => {
    const records = await savedOpening(
      source === "replacement guest" ? "replacement" : "guest",
      source === "newer" ? 12 : 1,
    );
    const h = harness({
      records: new Map(records),
      submitMove: async () => new Promise(() => {}),
    });
    const restore = h.blockStorage("missing");
    t.after(() => {
      h.authChange(null);
      h.instance.detachFromMatchSession();
    });
    await settleOpening(h, "invite", 10);
    restore();
    h.wake();
    await settle();
    if (source !== "earlier") {
      assert.deepEqual(h.records, records);
      return;
    }
    const key = moveDeliveryStorageKey(required(h.events.deliveries[0]).scope);
    const stored = JSON.parse(required(h.records.get(key)));
    assert.equal(stored.finished, true);
    assert.deepEqual(stored.pending, []);
    assert.equal(
      JSON.parse(required(h.records.get(key + ":result"))).revision,
      10,
    );
  });
}

test("reconnect only suspends the live journal after a long rematch series", async () => {
  const h = harness({ wagers: {} });
  for (let round = 0; round <= 100; round++) {
    const series = {
      state: /** @type {const} */ ("open"),
      indices: Array.from({ length: round }, (_, index) => index + 1),
    };
    h.setResponse(
      response(
        snapshot({
          revision: round + 1,
          hostRematches: series,
          guestRematches: series,
        }),
      ),
    );
    await h.connect();
    assert.equal(h.context()?.matchId, `invite${round || ""}`);
    assert.equal(h.writes.counts().moves, 1);
    assert.ok(h.writes.counts().recent <= 8);
    assert.equal(h.writes.counts().confirmedSurrenders, 0);
    if (round < 100) {
      assert.equal(h.matchClient.surrender(), true);
      await settle();
      assert.equal(h.writes.counts().confirmedSurrenders, 1);
    }
  }
  const before = h.events.deliveries.map((delivery) => delivery.suspensions);
  await h.connect();
  assert.equal(before.length, 101);
  assert.deepEqual(
    h.events.deliveries.map((d, i) => d.suspensions - required(before[i])),
    [...Array(100).fill(0), 1],
  );
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(h.writes.counts().moves, 0);
  assert.equal(h.writes.counts().ends, 0);
});

test("an in-flight round drains after detach and releases its delivery without another navigation", async () => {
  const ack = Promise.withResolvers();
  const h = harness({
    submitMove: async ({ inviteId, matchId, playerId }) => {
      await ack.promise;
      return {
        ok: true,
        outcome: "applied",
        inviteId,
        matchId,
        actorUid: playerId,
      };
    },
  });
  await h.connect();
  const move = "l10,5;l9,4";
  h.matchClient.sendMove(move, whiteOpening([move]).fen, "invite");
  const delivery = required(h.events.deliveries[0]);
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(h.writes.journals.find(delivery.scope), delivery);
  assert.ok(delivery.hasPendingMoves);
  ack.resolve(undefined);
  await settle();
  assert.equal(delivery.confirmedMoves, move);
  assert.equal(h.writes.journals.find(delivery.scope), undefined);
  assert.equal(h.records.size, 0);
});

for (const recovery of ["before wake", "after wake", "after reload"]) {
  test(`an acknowledged takeback survives failed cleanup and a stale readmission ${recovery}`, async () => {
    const ack = Promise.withResolvers();
    const input = "l10,5;l9,4";
    const opening = whiteOpening([input]);
    let attempts = 0;
    /** @type {NonNullable<Parameters<typeof harness>[0]>} */
    const options = {
      readMatch: () => opening,
      submitMove: async ({ inviteId, matchId, playerId }) => {
        attempts++;
        await ack.promise;
        return {
          ok: true,
          outcome: "applied",
          inviteId,
          matchId,
          actorUid: playerId,
        };
      },
    };
    let h = harness(options);
    await h.connect();
    h.matchClient.sendMove("z", match.fen, "invite");
    h.instance.detachFromMatchSession();
    await settle();
    const storage = h.storage;
    const { removeItem } = storage;
    storage.removeItem = () => {
      throw new Error("storage-unavailable");
    };
    ack.resolve(undefined);
    await settle();
    storage.removeItem = removeItem;
    if (recovery === "after reload") {
      h = harness({ ...options, records: new Map(h.records) });
    } else if (recovery === "after wake") {
      h.wake();
      await settle();
      assert.equal(h.records.size, 0);
    }
    await h.connect();
    await settle();
    assert.equal(attempts, 1);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    const current = required(h.events.matches.at(-1)).options;
    current.onSnapshot({
      ...required(current.initialSnapshot),
      hostMatch: whiteOpening([input, "z"]),
      revision: 3,
    });
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.currentMatch()?.flatMovesString, input + "-z");
    h.wake();
    await settle();
    assert.equal(h.records.size, 0);
    assert.equal(attempts, 1);
    h.instance.detachFromMatchSession();
  });
}

for (const action of ["surrender", "end"]) {
  test(`a detached ${action} retains its journal until it settles`, async () => {
    const ack = Promise.withResolvers();
    const h = harness({
      surrender: async () => {
        await ack.promise;
        return { ok: true };
      },
      end: async (input) => {
        await ack.promise;
        return {
          ok: true,
          inviteId: input.inviteId,
          actorUid: "host",
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    await h.connect();
    assert.equal(
      action === "surrender"
        ? h.matchClient.surrender()
        : h.matchClient.sendEndMatchIndicator(),
      true,
    );
    h.instance.detachFromMatchSession();
    await settle();
    assert.equal(h.writes.counts().moves, 1);
    ack.resolve(undefined);
    await settle();
    assert.equal(h.writes.counts().moves, 0);
    assert.equal(h.writes.counts().confirmedSurrenders, 0);
    assert.equal(h.writes.counts().ends, 0);
    assert.equal(h.records.size, 0);
    assert.deepEqual(h.events.errors, []);
  });
}

test("a metadata confirmation cannot retire a detached rematch operation before its request returns", async () => {
  const pending = Promise.withResolvers();
  let requests = 0;
  const h = harness({
    end: async ({ inviteId }) => {
      requests++;
      await pending.promise;
      return {
        ok: true,
        inviteId,
        actorUid: "host",
        rematches: { state: "ended", indices: [] },
      };
    },
  });
  await h.connect();
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await settle();
  assert.equal(requests, 1);
  required(h.channel()).emit(
    snapshot({ revision: 2, hostRematches: { state: "ended", indices: [] } }),
  );
  assert.equal(h.pendingEnd(), null);
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(h.writes.counts().ends, 1);
  h.wake();
  pending.resolve(undefined);
  await settle();
  assert.equal(requests, 1);
  assert.equal(h.writes.counts().ends, 0);
  assert.equal(h.writes.counts().moves, 0);
});

const rejectionReasons = [
  "match-move-illegal",
  "match-invalid",
  "match-state-ambiguous-pair",
  "match-state-revision-changed",
  "invalid-request",
];

for (const reason of rejectionReasons) {
  test(`a rejected win (${reason}) cancels End Match and blocks it during readmission`, async () => {
    const ack = Promise.withResolvers();
    let ends = 0;
    const h = harness({
      submitMove: async () => ack.promise,
      end: async () => {
        ends++;
        return {
          ok: true,
          inviteId: "invite",
          actorUid: "host",
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    await h.connect();
    const gate = Promise.withResolvers();
    const services = h.services;
    const bootstrap = services.readGameBootstrapViaApi;
    services.readGameBootstrapViaApi = async (...args) => {
      await gate.promise;
      return bootstrap(...args);
    };
    const move = "l10,5;l9,4";
    h.matchClient.sendMove(move, whiteOpening([move]).fen, "invite");
    const finish = assert.rejects(h.matchClient.finishMatch(), {
      message: reason,
    });
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    assert.ok(h.pendingEnd());
    ack.reject(
      Object.assign(new Error(reason), {
        code:
          reason === "invalid-request"
            ? "invalid-argument"
            : "failed-precondition",
      }),
    );
    await finish;
    await settle();
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.matchClient.sendEndMatchIndicator(), false);
    gate.resolve(undefined);
    await settle();
    h.wake();
    await settle();
    assert.equal(h.pendingEnd(), null);
    assert.equal(ends, 0);
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    h.instance.detachFromMatchSession();
    const reload = harness({ records: h.records });
    await reload.connect();
    assert.equal(reload.pendingEnd(), null);
    assert.equal(reload.matchClient.canSendMove("invite"), true);
    reload.instance.detachFromMatchSession();
  });
}

for (const terminal of [true, false]) {
  test(`a verified ${terminal ? "ending" : "position"} clears a rejected undo after partial readmission`, async () => {
    const opening = whiteOpening(["l10,5;l9,4"]);
    const h = harness({
      readMatch: () => opening,
      submitMove: async () => {
        throw Object.assign(new Error("match-move-illegal"), {
          code: "failed-precondition",
        });
      },
    });
    await h.connect();
    const initial = required(
      required(h.events.matches[0]).options.initialSnapshot,
    );
    h.setBootstrapMatch((pair) => ({ ...pair, guestMatch: null }));
    h.matchClient.sendMove("z", opening.fen, "invite");
    await settle();
    const channel = required(h.events.matches.at(-1)).options;
    const delivery = required(h.events.deliveries[0]);
    assert.equal(delivery.isConflicted, true);
    assert.equal(channel.needsBoardRepair?.(), true);
    assert.equal(h.matchClient.sendEndMatchIndicator(), false);
    channel.onSnapshot({
      ...initial,
      revision: 2,
      guestMatch: {
        ...required(initial.guestMatch),
        status: terminal ? "surrendered" : "active",
      },
    });
    assert.equal(delivery.isConflicted, false);
    assert.equal(channel.needsBoardRepair?.(), false);
    assert.equal(h.matchClient.canSendMove("invite"), !terminal);
    if (terminal) assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    h.instance.detachFromMatchSession();
  });
}

for (const reason of rejectionReasons)
  test(`End Match stays blocked when readmission drops the move acknowledged just before ${reason}`, async () => {
    const first = "l10,5;l9,4";
    const opening = whiteOpening([first]);
    const rejected = Promise.withResolvers();
    const h = harness({
      submitMove: async (request) =>
        moveBatchHistory(request) === first
          ? {
              ok: true,
              outcome: "applied",
              inviteId: request.inviteId,
              matchId: request.matchId,
              actorUid: request.playerId,
            }
          : rejected.promise,
    });
    await h.connect();
    h.matchClient.sendMove(first, opening.fen, "invite");
    await settle();
    const delivery = required(h.events.deliveries[0]);
    assert.equal(delivery.confirmedMoves, first);
    h.matchClient.sendMove("z", opening.fen, "invite");
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    rejected.reject(
      Object.assign(new Error(reason), {
        code:
          reason === "invalid-request"
            ? "invalid-argument"
            : "failed-precondition",
      }),
    );
    await settle();
    const channel = required(h.events.matches.at(-1)).options;
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.matchClient.sendEndMatchIndicator(), false);
    assert.equal(channel.needsBoardRepair?.(), true);
    channel.onSnapshot({
      ...required(channel.initialSnapshot),
      revision: 2,
      hostMatch: opening,
    });
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.currentMatch()?.flatMovesString, first);
    assert.equal(h.events.bootstrapReads.length, 2);
    h.instance.detachFromMatchSession();
  });

for (const replacement of [false, true]) {
  test(`a rejected undo keeps its confirmed opening through reload until ${replacement ? "a verified guest change" : "a current snapshot"}`, async () => {
    const first = "l10,5;l9,4";
    const opening = whiteOpening([first]);
    const attempts = /** @type {string[]} */ ([]);
    const original = harness({
      initial: response(snapshot({ revision: 4 })),
      submitMove: async (request) => {
        const { inviteId, matchId, playerId } = request;
        const flatMovesString = moveBatchHistory(request);
        attempts.push(flatMovesString);
        if (flatMovesString !== first)
          throw Object.assign(new Error("match-move-illegal"), {
            code: "failed-precondition",
          });
        return {
          ok: true,
          outcome: "applied",
          inviteId,
          matchId,
          actorUid: playerId,
        };
      },
    });
    await original.connect();
    original.matchClient.sendMove(first, opening.fen, "invite");
    await settle();
    assert.equal(required(original.events.deliveries[0]).confirmedMoves, first);
    original.matchClient.sendMove("z", opening.fen, "invite");
    await settle();
    assert.equal(original.matchClient.canSendMove("invite"), false);
    const records = new Map(original.records);
    original.instance.detachFromMatchSession();
    const reload = harness({
      initial: response(
        snapshot({ revision: 3, guestId: replacement ? "other" : "guest" }),
      ),
      records,
      submitMove: original.services.submitMoveViaApi,
    });
    await reload.connect();
    reload.wake();
    await settle();
    const channel = required(reload.events.matches.at(-1)).options;
    const initial = required(channel.initialSnapshot);
    assert.equal(reload.matchClient.canSendMove("invite"), false);
    assert.equal(reload.matchClient.sendEndMatchIndicator(), false);
    assert.equal(channel.needsBoardRepair?.(), true);
    channel.onSnapshot({ ...initial, revision: 4, guestMatch: null });
    assert.equal(reload.matchClient.canSendMove("invite"), false);
    if (!replacement) {
      channel.onSnapshot({ ...initial, revision: 4 });
      assert.equal(reload.matchClient.canSendMove("invite"), false);
    }
    channel.onSnapshot({
      ...initial,
      revision: 5,
      hostMatch: replacement ? match : opening,
    });
    await settle();
    assert.equal(
      reload.currentMatch()?.flatMovesString,
      replacement ? "" : first,
    );
    assert.equal(reload.matchClient.canSendMove("invite"), true);
    assert.equal(channel.needsBoardRepair?.(), false);
    assert.deepEqual(attempts, [first, first + "-z"]);
    assert.equal(records.size, 1);
    assert.ok([...records.keys()].every((key) => key.endsWith(":conflict")));
    reload.instance.detachFromMatchSession();
  });
}

async function rejectedUndoWithIncompleteEnding(inline = false) {
  const opening = whiteOpening(["l10,5;l9,4"]);
  const original = harness({
    readMatch: () => opening,
    submitMove: async () => {
      throw Object.assign(new Error("match-move-illegal"), {
        code: "failed-precondition",
      });
    },
  });
  await original.connect();
  const channel = required(original.events.matches[0]).options;
  const current = required(channel.initialSnapshot);
  const guestMatch = {
    ...required(current.guestMatch),
    status: /** @type {const} */ ("surrendered"),
  };
  if (inline) {
    const storage = original.storage;
    const { setItem } = storage;
    storage.setItem = (key, text) => {
      if (key.endsWith(":result")) throw new Error("storage full");
      setItem(key, text);
    };
  }
  original.matchClient.sendMove("z", opening.fen, "invite");
  channel.onSnapshot({ ...current, revision: 2, hostMatch: null });
  await settle();
  required(original.events.matches.at(-1)).options.onSnapshot({
    ...current,
    revision: 7,
    hostMatch: null,
    guestMatch,
  });
  assert.equal(original.matchClient.isAwaitingMatchResult(), true);
  original.instance.detachFromMatchSession();
  return { opening, current, guestMatch, records: new Map(original.records) };
}

test("an incomplete ending after a rejected undo survives a reload of the last playable position", async () => {
  const { opening, current, guestMatch, records } =
    await rejectedUndoWithIncompleteEnding();
  const reload = harness({
    records,
    initial: response(snapshot({ revision: 2 })),
    readMatch: () => opening,
  });
  await reload.connect();
  assert.equal(reload.matchClient.isAwaitingMatchResult(), true);
  assert.equal(reload.matchClient.canSendMove("invite"), false);
  const repaired = required(reload.events.matches.at(-1)).options;
  repaired.onSnapshot({ ...current, revision: 7, guestMatch });
  assert.equal(reload.matchClient.isAwaitingMatchResult(), false);
  assert.equal(reload.matchClient.canSendMove("invite"), false);
  assert.equal(reload.records.size, 1);
  assert.ok(
    [...reload.records.keys()].every((key) => key.endsWith(":conflict")),
  );
  reload.instance.detachFromMatchSession();
});

for (const inline of [false, true]) {
  const modes = ["before takeback", "on reattach", "read-only"];
  if (!inline) modes.push("failed read on startup", "failed read on return");
  for (const mode of modes) {
    test(`storage recovery preserves the ${inline ? "inline" : "split"} surrender checkpoint (${mode})`, async (t) => {
      const { opening, current, guestMatch, records } =
        await rejectedUndoWithIncompleteEnding(inline);
      const stale = harness({ records, readMatch: () => opening });
      t.after(() => stale.instance.detachFromMatchSession());
      const storage = stale.storage;
      if (mode === "read-only")
        storage.setItem = () => {
          throw new Error("storage-quota-exceeded");
        };
      const failRead = mode.startsWith("failed read");
      const { getItem } = storage;
      if (failRead)
        storage.getItem = (key) => {
          if (!key.endsWith(":result")) return getItem(key);
          storage.getItem = getItem;
          throw new Error("storage-unavailable");
        };
      const restore =
        mode === "failed read on startup" ? undefined : stale.blockStorage();
      stale.instance.connectToGame("login", "invite", false);
      await settle();
      if (restore) {
        assert.equal(stale.matchClient.canSendMove("invite"), true);
        stale.setOnline(false);
        if (mode !== "on reattach") restore();
        stale.matchClient.sendMove("z", whiteOpening([]).fen, "invite");
        await settle();
      }
      if (failRead) {
        assert.equal(storage.getItem, getItem);
        const channel = required(stale.events.matches.at(-1)).options;
        channel.onSnapshot({ ...current, revision: 2 });
      } else if (mode === "on reattach") {
        stale.instance.detachFromMatchSession();
        required(restore)();
        await stale.connect();
      }
      assert.equal(stale.matchClient.isAwaitingMatchResult(), true);
      assert.equal(stale.matchClient.canSendMove("invite"), false);
      const reload = harness({
        records: new Map(records),
        readMatch: () => opening,
      });
      t.after(() => reload.instance.detachFromMatchSession());
      reload.setOnline(false);
      await reload.connect();
      const channel = required(reload.events.matches.at(-1)).options;
      assert.equal(reload.matchClient.isAwaitingMatchResult(), true);
      assert.equal(reload.matchClient.canSendMove("invite"), false);
      channel.onSnapshot({ ...current, revision: 6, guestMatch });
      assert.equal(reload.matchClient.isAwaitingMatchResult(), true);
      channel.onSnapshot({ ...current, revision: 7, guestMatch });
      assert.equal(reload.matchClient.isAwaitingMatchResult(), false);
      assert.equal(reload.matchClient.canSendMove("invite"), false);
    });
  }
}

for (const stage of ["readmission", "live repair", "reload"]) {
  test(`a variant rejection requires a verified opening on ${stage}`, async () => {
    const immediate = stage === "readmission";
    const input = "l10,5;l9,4";
    const game = new Game({ variant: "SwappedManaRows" });
    const opening = {
      ...match,
      gameVariant: immediate ? game.variant : "Classic",
      fen: game.toFen(),
    };
    const guest = { ...opening, color: /** @type {const} */ ("black") };
    const variants = /** @type {(string | undefined)[]} */ ([]);
    let h = harness({
      submitMove: async ({ inviteId, matchId, playerId, gameVariant }) => {
        variants.push(gameVariant);
        if (variants.length === 1)
          throw Object.assign(new Error("match-state-game-variant-conflict"), {
            code: "failed-precondition",
          });
        return {
          ok: true,
          outcome: "applied",
          inviteId,
          matchId,
          actorUid: playerId,
        };
      },
    });
    await h.connect();
    const services = h.services;
    if (immediate)
      h.setBootstrapMatch((pair) => ({
        ...pair,
        hostMatch: opening,
        guestMatch: guest,
      }));
    h.matchClient.sendMove(input, whiteOpening([input]).fen, "invite");
    await settle();
    if (stage === "reload") {
      h.instance.detachFromMatchSession();
      h = harness({
        records: new Map(h.records),
        submitMove: services.submitMoveViaApi,
      });
      await h.connect();
    }
    if (!immediate) {
      const channel = required(h.events.matches.at(-1)).options;
      const initial = required(channel.initialSnapshot);
      assert.equal(h.matchClient.sendEndMatchIndicator(), false);
      channel.onSnapshot({ ...initial, revision: 2, hostMatch: opening });
      assert.equal(h.matchClient.sendEndMatchIndicator(), false);
      assert.equal(channel.needsBoardRepair?.(), true);
      channel.onSnapshot({
        ...initial,
        revision: 3,
        hostMatch: opening,
        guestMatch: guest,
      });
    }
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.currentMatch()?.fen, opening.fen);
    assert.equal(game.playFen(input).kind, "complete");
    h.matchClient.sendMove(input, game.toFen(), "invite");
    await settle();
    assert.deepEqual(variants, ["Classic", "SwappedManaRows"]);
    assert.equal(h.events.bootstrapReads.length, stage === "reload" ? 1 : 2);
    h.instance.detachFromMatchSession();
  });
}

for (const [correction, queued] of /** @type {const} */ ([
  ["variant", true],
  ["variant and FEN", true],
  ["variant and FEN", false],
])) {
  test(`late storage after correcting the ${correction} allows a ${queued ? "queued" : "new"} opening`, async (t) => {
    const input = "l10,5;l9,4";
    const game = new Game({ variant: "SwappedManaRows" });
    const opening = { ...match, gameVariant: game.variant, fen: game.toFen() };
    const first = harness({
      submitMove: async () => {
        throw Object.assign(new Error("match-state-game-variant-conflict"), {
          code: "failed-precondition",
        });
      },
    });
    await first.connect();
    first.matchClient.sendMove(input, whiteOpening([input]).fen, "invite");
    await settle();
    const records = new Map(first.records);
    first.instance.detachFromMatchSession();
    const key = moveDeliveryStorageKey(
      required(first.events.deliveries[0]).scope,
    );
    const saved = JSON.parse(required(records.get(key)));
    assert.equal(saved.rejected, "variant");
    assert.equal(saved.confirmed.fen, match.fen);
    assert.notEqual(saved.confirmed.fen, opening.fen);
    if (correction === "variant") {
      saved.confirmed.fen = opening.fen;
      records.clear();
      records.set(key, JSON.stringify(saved));
    }
    const variants = /** @type {(string | undefined)[]} */ ([]);
    const h = harness({
      records,
      async submitMove({ inviteId, matchId, playerId, gameVariant }) {
        variants.push(gameVariant);
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
    });
    t.after(() => {
      h.authChange(null);
      h.instance.detachFromMatchSession();
    });
    h.setBootstrapMatch((pair) => ({
      ...pair,
      hostMatch: opening,
      guestMatch: { ...opening, color: "black" },
    }));
    const restore = h.blockStorage("missing");
    h.setOnline(false);
    h.instance.connectToGame("login", "invite", false);
    await settle();
    const channel = required(h.events.matches.at(-1)).options;
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.currentMatch()?.fen, opening.fen);
    assert.equal(game.playFen(input).kind, "complete");
    if (queued) h.matchClient.sendMove(input, game.toFen(), "invite");
    restore();
    h.setOnline(true);
    channel.onSnapshot({ ...required(channel.initialSnapshot), revision: 3 });
    await settle();
    if (!queued) {
      assert.equal(h.matchClient.canSendMove("invite"), true);
      h.matchClient.sendMove(input, game.toFen(), "invite");
      await settle();
    }
    h.wake();
    await settle();
    assert.deepEqual(variants, [game.variant]);
  });
}

for (const [reason, canRemove] of /** @type {const} */ ([
  ["match-move-unapproved", true],
  ["match-move-unapproved", false],
  ["match-move-finished", false],
])) {
  test(`a failed ${reason} write cannot resurrect a detached move when removal ${canRemove ? "succeeds" : "fails"}`, async () => {
    const ack = Promise.withResolvers();
    let attempts = 0;
    const h = harness({
      submitMove: async () => {
        attempts++;
        return ack.promise;
      },
    });
    await h.connect();
    const input = "l10,5;l9,4";
    h.matchClient.sendMove(input, whiteOpening([input]).fen, "invite");
    h.instance.detachFromMatchSession();
    await settle();
    const delivery = required(h.events.deliveries[0]);
    const storage = h.storage;
    const { setItem, removeItem } = storage;
    const fail = () => {
      throw new Error("storage-unavailable");
    };
    storage.setItem = fail;
    if (!canRemove) storage.removeItem = fail;
    ack.reject(
      Object.assign(new Error(reason), {
        code: "failed-precondition",
      }),
    );
    await settle();
    storage.setItem = setItem;
    storage.removeItem = removeItem;
    assert.equal(h.writes.journals.find(delivery.scope), delivery);
    if (canRemove)
      assert.ok([...h.records.keys()].every((key) => key.endsWith(":result")));
    if (!canRemove && reason !== "match-move-finished") {
      h.wake();
      await settle();
      assert.equal(h.writes.journals.find(delivery.scope), undefined);
      const entry = required(
        [...h.records].find(([key]) => !key.endsWith(":result")),
      );
      assert.deepEqual(JSON.parse(entry[1]).pending, []);
      assert.equal(JSON.parse(entry[1]).rejected, "move");
    }
    await h.connect();
    await settle();
    assert.equal(attempts, 1);
    if (reason === "match-move-finished") {
      assert.equal(h.matchClient.canSendMove("invite"), false);
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
      const { options } = required(h.events.matches.at(-1));
      const initial = required(options.initialSnapshot);
      options.onSnapshot({
        ...initial,
        revision: 2,
        guestMatch: { ...required(initial.guestMatch), status: "surrendered" },
      });
      assert.equal(h.matchClient.isAwaitingMatchResult(), false);
      assert.equal(h.matchClient.canSendMove("invite"), false);
    } else {
      assert.equal(h.currentMatch()?.flatMovesString, "");
      assert.equal(h.matchClient.canSendMove("invite"), true);
      assert.equal(h.records.size, 0);
    }
    h.instance.detachFromMatchSession();
    await settle();
    assert.equal(h.writes.journals.find(delivery.scope), undefined);
  });
}

for (const reason of rejectionReasons) {
  test(`a detached ${reason} rejection cannot replay after a wake or reload`, async () => {
    const ack = Promise.withResolvers();
    let attempts = 0;
    const submitMove = () => {
      attempts++;
      return ack.promise;
    };
    const h = harness({ submitMove });
    await h.connect();
    const move = "l10,5;l9,4";
    h.matchClient.sendMove(move, whiteOpening([move]).fen, "invite");
    h.instance.detachFromMatchSession();
    await settle();
    ack.reject(
      Object.assign(new Error(reason), {
        code:
          reason === "invalid-request"
            ? "invalid-argument"
            : "failed-precondition",
      }),
    );
    await settle();
    const records = new Map(h.records);
    h.wake();
    await settle();
    const reload = harness({ records, submitMove });
    await reload.connect();
    await settle();
    assert.equal(attempts, 1);
    assert.equal(h.writes.counts().moves, 0);
    assert.equal(reload.currentMatch()?.flatMovesString, "");
    assert.equal(reload.matchClient.canSendMove("invite"), true);
    reload.instance.detachFromMatchSession();
  });
}

for (const finished of [true, false]) {
  test(
    finished
      ? "an unreadable detached finish blocks replay until the game result arrives"
      : "an unreadable detached rejection blocks replay on reload but allows a deliberate retry",
    async (t) => {
      const reply = Promise.withResolvers();
      const h = harness({ submitMove: async () => reply.promise });
      await h.connect();
      h.matchClient.sendMove(first, opening.fen, "invite");
      h.instance.detachFromMatchSession();
      await settle();
      const { getItem } = h.storage;
      h.storage.getItem = (key) => {
        if (key.includes("pending-moves:"))
          throw new Error("storage-unavailable");
        return getItem(key);
      };
      reply.reject(
        Object.assign(
          new Error(
            finished ? "match-move-finished" : "match-state-revision-changed",
          ),
          {
            code: "failed-precondition",
          },
        ),
      );
      await settle();
      const reload = harness({ records: new Map(h.records) });
      t.after(() => reload.instance.detachFromMatchSession());
      const resend = t.mock.method(
        reload.services,
        "submitMoveViaApi",
        () => new Promise(() => {}),
      );
      await reload.connect();
      assert.equal(resend.mock.callCount(), 0);
      assert.ok(
        [...reload.records.keys()].every((key) => !key.endsWith(":outcome")),
      );
      if (finished) {
        assert.equal(reload.matchClient.canSendMove("invite"), false);
        assert.equal(reload.matchClient.isAwaitingMatchResult(), true);
        const channel = required(reload.events.matches.at(-1)).options;
        const pair = required(channel.initialSnapshot);
        channel.onSnapshot({
          ...pair,
          revision: 2,
          guestMatch: { ...required(pair.guestMatch), status: "surrendered" },
        });
        assert.equal(reload.matchClient.isAwaitingMatchResult(), false);
        assert.equal(resend.mock.callCount(), 0);
        return;
      }
      assert.equal(reload.currentMatch()?.flatMovesString, "");
      assert.equal(reload.matchClient.canSendMove("invite"), true);
      reload.setOnline(false);
      reload.matchClient.sendMove(first, opening.fen, "invite");
      const retry = harness({
        records: new Map(reload.records),
        submitMove: async ({ inviteId, matchId, playerId }) => ({
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        }),
      });
      t.after(() => retry.instance.detachFromMatchSession());
      const submit = t.mock.method(retry.services, "submitMoveViaApi");
      await retry.connect();
      assert.equal(submit.mock.callCount(), 1);
      assert.equal(
        moveBatchHistory(required(submit.mock.calls[0]).arguments[0]),
        first,
      );
    },
  );
}

/** @param {import("node:test").TestContext} t @param {Map<string, string>} records */
async function rejectDetachedOpening(t, records) {
  const reply = Promise.withResolvers();
  const h = harness({ records, submitMove: async () => reply.promise });
  const restore = h.blockStorage("missing");
  const submit = t.mock.method(h.services, "submitMoveViaApi");
  h.instance.connectToGame("login", "invite", false);
  await settle();
  h.matchClient.sendMove(first, opening.fen, "invite");
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(submit.mock.callCount(), 1);
  restore();
  reply.reject(
    Object.assign(new Error("match-state-revision-changed"), {
      code: "failed-precondition",
    }),
  );
  await settle();
  return h;
}

for (const replacement of [false, true]) {
  test(`a detached rejection ${replacement ? "preserves a replacement guest's" : "cancels its own"} saved End Match before reload without a wake`, async (t) => {
    const guestId = replacement ? "replacement" : "guest";
    const original = harness({
      initial: response(snapshot({ guestId, revision: 2 })),
    });
    original.setOnline(false);
    await original.connect();
    original.matchClient.sendMove(first, opening.fen, "invite");
    assert.equal(original.matchClient.sendEndMatchIndicator(), true);
    const saved = required(original.pendingEnd());
    const records = new Map(original.records);
    original.instance.detachFromMatchSession();

    const h = await rejectDetachedOpening(t, records);
    const reload = harness({
      records: new Map(records),
      initial: response(snapshot({ guestId, revision: 3 })),
      readMatch: () => opening,
    });
    t.after(() => reload.instance.detachFromMatchSession());
    const end = t.mock.method(reload.services, "endRematchViaApi");
    await reload.connect();
    assert.equal(
      end.mock.callCount(),
      replacement ? 1 : 0,
      "lost the replacement guest's close on reload",
    );
    assert.equal(
      h.pendingEnd()?.operationId,
      replacement ? saved.operationId : undefined,
    );
    assert.equal(reload.matchClient.rematchSeriesEndIsIndicated(), replacement);
    assert.equal(reload.pendingEnd(), null);
  });
}

test("discarding an earlier guest's rejected opening on wake preserves the replacement guest's End Match", async (t) => {
  const records = await savedOpening("guest", 2);
  const initial = response(snapshot({ guestId: "replacement", revision: 3 }));
  const replacement = harness({ initial, records });
  replacement.setOnline(false);
  const fail = () => {
    throw new Error("storage-unavailable");
  };
  const { removeItem, setItem } = replacement.storage;
  replacement.storage.removeItem = fail;
  replacement.storage.setItem = fail;
  replacement.instance.connectToGame("login", "invite", false);
  await settle();
  Object.assign(replacement.storage, { removeItem, setItem });
  assert.equal(replacement.matchClient.sendEndMatchIndicator(), true);
  const saved = required(replacement.pendingEnd());
  replacement.instance.detachFromMatchSession();

  const h = await rejectDetachedOpening(t, new Map(records));
  t.after(h.pauseEnds);
  assert.equal(
    h.pendingEnd()?.operationId,
    saved.operationId,
    "lost the replacement guest's close before wake",
  );
  h.setResponse(initial);
  h.wake();
  await settle();
  const key = moveDeliveryStorageKey(required(h.events.deliveries[0]).scope);
  assert.equal(h.records.get(key + ":conflict"), required(records.get(key)));
  assert.deepEqual(JSON.parse(required(h.records.get(key))).pending, []);
  assert.equal(h.pendingEnd()?.operationId, saved.operationId);

  const reload = harness({ initial, records: new Map(h.records) });
  t.after(() => reload.instance.detachFromMatchSession());
  const end = t.mock.method(reload.services, "endRematchViaApi");
  await reload.connect();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(end.mock.calls[0]?.arguments[0].operationId, saved.operationId);
  assert.equal(reload.pendingEnd(), null);
});

for (const recovery of [
  "readmission",
  "reload",
  "reload with a failed checkpoint",
]) {
  test(`a detached rejection keeps the opponent's confirmed turn through stale and partial bootstraps after ${recovery}`, async () => {
    const ack = Promise.withResolvers();
    const options = {
      initial: response(snapshot(), { role: "guest", actorUid: "guest" }),
      readMatch: () => ({ ...match, color: /** @type {const} */ ("black") }),
      submitMove: async () => ack.promise,
    };
    let h = harness(options);
    await h.connect();
    const channel = required(h.events.matches[0]);
    const hostMatch = whiteOpening([
      "l10,5;l9,4",
      "z",
      ...[3, 4, 5, 6, 7].map((col) => `l10,${col};l9,${col}`),
    ]);
    const confirmed = {
      ...required(channel.options.initialSnapshot),
      revision: 8,
      hostMatch,
    };
    channel.options.onSnapshot(confirmed);
    await settle();
    if (recovery === "reload with a failed checkpoint") {
      const storage = h.storage;
      const { setItem } = storage;
      storage.setItem = (key, text) => {
        if (key.endsWith(":result")) throw new Error("storage full");
        setItem(key, text);
      };
    }
    h.matchClient.sendMove("l0,5;l1,4", match.fen, "invite");
    h.instance.detachFromMatchSession();
    ack.reject(
      Object.assign(new Error("match-move-illegal"), {
        code: "failed-precondition",
      }),
    );
    await settle();
    assert.equal(h.writes.counts().moves, 0);
    if (recovery !== "readmission")
      h = harness({ ...options, records: new Map(h.records) });
    await h.connect();
    assert.equal(h.matchClient.canSendMove("invite"), false);
    const reopened = required(h.events.matches.at(-1));
    reopened.options.onSnapshot({ ...confirmed, hostMatch: null });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    reopened.options.onSnapshot({ ...confirmed, hostMatch: match });
    assert.equal(h.matchClient.canSendMove("invite"), false);
    reopened.options.onSnapshot(confirmed);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(
      h.matchClient.getCachedHistoricalMatchPair("invite")?.hostMatch
        ?.flatMovesString,
      hostMatch.flatMovesString,
    );
    h.instance.detachFromMatchSession();
  });
}

for (const [host, guest, pending] of /** @type {const} */ ([
  [[1, 3], [1], false],
  [[1, 2, 3], [1], false],
  [[1, 3, 4], [1, 2], false],
  [[1, 3, 4], [1, 3], true],
])) {
  test(`rematch controls agree with the selected round for ${host} and ${guest}`, async () => {
    const h = harness({
      initial: response(
        snapshot({
          hostRematches: { state: "open", indices: [...host] },
          guestRematches: { state: "open", indices: [...guest] },
        }),
      ),
    });
    await h.connect();
    const series = required(h.matchClient.getRematchSeriesDescriptor());
    const latest = required(series.matches.at(-1));
    assert.equal(latest.isActiveMatch, true);
    assert.equal(latest.isPendingResponse, pending);
    assert.equal(latest.matchId, pending ? "invite4" : "invite1");
    h.instance.detachFromMatchSession();
  });
}

test("a temporary unpaired room keeps the queued opening through a partial read and retries once when paired", async () => {
  const input = "l10,5;l9,4";
  const opening = whiteOpening([input]);
  let calls = 0;
  const h = harness({
    submitMove: async ({ inviteId, matchId, playerId, confirmed, actions }) => {
      assert.equal(confirmed.flatMovesString, "");
      assert.deepEqual(actions, [[input, opening.fen]]);
      if (++calls === 1)
        throw Object.assign(new Error("match-move-unpaired"), {
          code: "failed-precondition",
        });
      return {
        ok: true,
        outcome: "applied",
        inviteId,
        matchId,
        actorUid: playerId,
      };
    },
  });
  await h.connect();
  h.setBootstrapMatch((pair) => ({ ...pair, guestMatch: null }));
  h.matchClient.sendMove(input, opening.fen, "invite");
  await settle();
  const delivery = required(h.events.deliveries[0]);
  assert.equal(delivery.needsPair, true);
  assert.equal(delivery.isConflicted, false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  h.wake();
  await settle();
  assert.equal(calls, 1);
  const channel = required(h.events.matches.at(-1));
  assert.equal(channel.options.initialSnapshot?.guestMatch, null);
  channel.options.onSnapshot({
    ...required(channel.options.initialSnapshot),
    guestMatch: { ...match, color: "black" },
  });
  await settle();
  assert.equal(calls, 2);
  assert.equal(delivery.confirmedMoves, input);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.records.size, 0);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

for (const retire of [false, true])
  for (const scenario of ["takeback", "surrender", "opponent takeback"]) {
    test(`a stale bootstrap cannot erase a confirmed ${scenario} on ${retire ? "later" : "immediate"} readmission`, async () => {
      const h = harness({
        initial:
          scenario === "opponent takeback"
            ? response(snapshot(), { role: "guest", actorUid: "guest" })
            : response(),
        readMatch: () =>
          scenario === "opponent takeback"
            ? { ...match, color: "black" }
            : match,
        submitMove: async ({ inviteId, matchId, playerId }) => ({
          ok: true,
          outcome: "applied",
          inviteId,
          matchId,
          actorUid: playerId,
        }),
      });
      const input = "l10,5;l9,4";
      await h.connect();
      const after = { ...match, flatMovesString: input + "-z" };
      if (scenario === "opponent takeback") {
        const channel = required(h.events.matches[0]);
        channel.options.onSnapshot({
          ...required(channel.options.initialSnapshot),
          revision: 3,
          hostMatch: after,
        });
      } else if (scenario === "surrender")
        assert.equal(h.matchClient.surrender(), true);
      else {
        h.matchClient.sendMove(input, whiteOpening([input]).fen, "invite");
        await settle();
        h.matchClient.sendMove("z", match.fen, "invite");
      }
      await settle();
      h.instance.detachFromMatchSession();
      if (retire) {
        await settle();
        assert.equal(h.writes.counts().moves, 0);
      }
      await h.connect();
      assert.equal(h.matchClient.canSendMove("invite"), false);
      const channel = required(h.events.matches.at(-1));
      channel.options.onSnapshot({
        ...required(channel.options.initialSnapshot),
        revision: 3,
        hostMatch:
          scenario === "surrender"
            ? { ...match, status: "surrendered" }
            : after,
      });
      await settle();
      if (scenario === "surrender")
        assert.equal(h.currentMatch()?.status, "surrendered");
      else {
        assert.equal(
          h.matchClient.getCachedHistoricalMatchPair("invite")?.hostMatch
            ?.flatMovesString,
          after.flatMovesString,
        );
        assert.equal(h.matchClient.canSendMove("invite"), true);
      }
      assert.equal(h.events.bootstrapReads.length, 2);
      assert.deepEqual(h.events.errors, []);
      h.instance.detachFromMatchSession();
    });
  }

function resultHarness(holdMove = false) {
  const h = harness(
    holdMove ? { submitMove: async () => new Promise(() => {}) } : {},
  );
  const services = h.services;
  const receive = services.didReceiveMatchUpdates;
  services.didReceiveMatchUpdates = (update, current) => {
    receive(update, current);
    return !!update.confirmedResult;
  };
  return h;
}

for (const reason of ["opponent surrender", "timer"]) {
  test(`a confirmed ${reason} stays read-only if a newly opened board receives an older snapshot`, async () => {
    const h = resultHarness();
    await h.connect();
    const initial = required(
      required(h.events.matches.at(-1)).options.initialSnapshot,
    );
    const guest = required(initial.guestMatch);
    const finished = {
      ...initial,
      revision: 2,
      guestMatch:
        reason === "timer"
          ? { ...guest, timer: /** @type {const} */ ({ state: "finished" }) }
          : { ...guest, status: /** @type {const} */ ("surrendered") },
    };
    for (let round = 0; round < 2; round++) {
      required(h.events.matches.at(-1)).options.onSnapshot(finished);
      assert.equal(h.matchClient.canSendMove("invite"), false);
      h.instance.detachFromMatchSession();
      if (round === 0) await settle();
      await h.connect();
      assert.equal(h.matchClient.canSendMove("invite"), false);
      assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    }
    required(h.events.matches.at(-1)).options.onSnapshot(finished);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

async function finishPendingUndo(failCheckpoint = false) {
  const opening = whiteOpening(["l10,5;l9,4"]);
  const original = harness({
    readMatch: () => opening,
    submitMove: async () => new Promise(() => {}),
  });
  await original.connect();
  const channel = required(original.events.matches[0]).options;
  const initial = required(channel.initialSnapshot);
  const terminal = {
    ...initial,
    revision: 10,
    guestMatch: {
      ...required(initial.guestMatch),
      status: /** @type {const} */ ("surrendered"),
    },
  };
  original.matchClient.sendMove("z", match.fen, "invite");
  const storage = original.storage;
  const { setItem } = storage;
  if (failCheckpoint)
    storage.setItem = (key, value) => {
      if (key.endsWith(":result")) throw new Error("storage-unavailable");
      setItem(key, value);
    };
  channel.onSnapshot(terminal);
  storage.setItem = setItem;
  return { original, opening, initial, terminal };
}

test("reload retains the actual surrender revision after the separate checkpoint write fails", async () => {
  const { original, opening, terminal } = await finishPendingUndo(true);
  const h = harness({
    readMatch: () => opening,
    records: new Map(original.records),
  });
  original.instance.detachFromMatchSession();
  await h.connect();
  const channel = required(h.events.matches.at(-1)).options;
  channel.onSnapshot({ ...terminal, revision: 2 });
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  channel.onSnapshot(terminal);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  h.instance.detachFromMatchSession();
});

test("a failed result checkpoint cannot roll back the revision of a surrender that preempted an undo", async () => {
  const { original: h, terminal } = await finishPendingUndo(true);
  h.instance.detachFromMatchSession();
  await settle();
  h.wake();
  await settle();
  await h.connect();
  const current = required(h.events.matches.at(-1)).options;
  current.onSnapshot({ ...terminal, revision: 2 });
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  current.onSnapshot(terminal);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  h.instance.detachFromMatchSession();
  await settle();
  assert.equal(h.writes.counts().moves, 0);
});

test("a verified replacement opening supersedes the prior guest’s in-memory checkpoint", async (t) => {
  const opening = whiteOpening(["l10,5;l9,4"]);
  let actor = match;
  const h = harness({ wagers: {}, readMatch: () => actor });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const { options } = required(h.events.matches.at(-1));
  options.onSnapshot({
    ...required(options.initialSnapshot),
    revision: 10,
    hostMatch: opening,
  });
  h.instance.detachFromMatchSession();
  await settle();
  const newer = snapshot({ guestId: "replacement", revision: 11 });
  h.setResponse(response(newer));
  await h.connect();
  assert.equal(h.currentMatch()?.flatMovesString, "");
  assert.equal(h.matchClient.canSendMove("invite"), true);
  h.instance.detachFromMatchSession();
  await settle();
  actor = opening;
  h.setResponse(response(snapshot({ revision: 10 })));
  await h.connect();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(
    required(h.events.matches.at(-1)).options.needsBoardRepair?.(),
    true,
  );
  h.instance.detachFromMatchSession();
  actor = match;
  h.setResponse(response(newer));
  await h.connect();
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.deepEqual(h.events.errors, []);
});

for (const reload of [false, true]) {
  test(`a surrender that preempts an undo survives a stale ${reload ? "reload" : "readmission after pruning"}`, async () => {
    const { original, opening, terminal } = await finishPendingUndo();
    original.instance.detachFromMatchSession();
    await settle();
    assert.equal(original.writes.counts().moves, 0);
    if (!reload) {
      for (const key of original.records.keys())
        if (key.endsWith(":result")) original.records.delete(key);
    }
    const h = reload
      ? harness({
          readMatch: () => opening,
          records: new Map(original.records),
        })
      : original;
    await h.connect();
    const current = required(h.events.matches.at(-1)).options;
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(current.needsBoardRepair?.(), true);
    current.onSnapshot({ ...terminal, revision: 2 });
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    current.onSnapshot(terminal);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(current.needsBoardRepair?.(), false);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

for (const admission of ["reload", "pairing", "live replacement"]) {
  test(`a finished journal waits for a current, verified new guest on ${admission}`, async () => {
    const { original, opening, initial } = await finishPendingUndo();
    const saved = new Map(original.records);
    const guestId = "another-guest";
    const live = admission === "live replacement";
    const h = live
      ? original
      : harness({
          records: new Map(saved),
          initial: response(
            snapshot({ guestId: admission === "pairing" ? null : guestId }),
          ),
        });
    if (!live) {
      original.instance.detachFromMatchSession();
      await h.connect();
    }
    if (admission !== "reload") {
      assert.equal(h.matchClient.canSendMove("invite"), false);
      const paired = snapshot({ guestId, revision: 2 });
      h.setResponse(response(paired));
      required(h.channel()).emit(paired);
      await settle();
    }
    const current = required(h.events.matches.at(-1)).options;
    const replacement = {
      ...initial,
      guestPlayerId: guestId,
      hostMatch: match,
    };
    if (admission === "pairing") current.onSnapshot(replacement);
    const checkHeld = () => {
      assert.equal(h.matchClient.canSendMove("invite"), false);
      assert.equal(current.needsBoardRepair?.(), true);
      assert.equal(required(h.events.deliveries.at(-1)).isFinished, true);
      assert.deepEqual(h.records, saved);
    };
    checkHeld();
    current.onSnapshot({ ...replacement, revision: 10, guestMatch: null });
    checkHeld();
    current.onSnapshot({
      ...replacement,
      revision: 11,
      hostMatch: { ...match, fen: opening.fen },
    });
    checkHeld();
    current.onSnapshot({ ...replacement, revision: 12 });
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(current.needsBoardRepair?.(), false);
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.records.size, 1);
    assert.ok([...h.records.keys()].every((key) => key.endsWith(":finished")));
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

test("an incomplete guest change preserves the original result through reload and an actor reset", async () => {
  const { original, opening, terminal } = await finishPendingUndo();
  const saved = new Map(original.records);
  original.instance.detachFromMatchSession();
  const partial = harness({
    records: new Map(saved),
    initial: response(snapshot({ guestId: "other", revision: 11 })),
  });
  partial.setBootstrapMatch((pair) => ({ ...pair, guestMatch: null }));
  await partial.connect();
  assert.equal(partial.matchClient.canSendMove("invite"), false);
  assert.deepEqual(partial.records, saved);
  partial.instance.detachFromMatchSession();

  const h = harness({ records: new Map(partial.records) });
  await h.connect();
  const current = required(h.events.matches.at(-1)).options;
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  current.onSnapshot({ ...terminal, revision: 9 });
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  current.onSnapshot({ ...terminal, hostMatch: match });
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.deepEqual(h.records, saved);
  current.onSnapshot(terminal);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(h.currentMatch()?.flatMovesString, opening.flatMovesString);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

test("a terminal pair that confirms a detached move stays final through an intervening older snapshot", async () => {
  const h = resultHarness(true);
  const services = h.services;
  await h.connect();
  const initial = required(
    required(h.events.matches[0]).options.initialSnapshot,
  );
  const input = "l10,5;l9,4";
  const hostMatch = whiteOpening([input]);
  const earlier = { ...initial, hostMatch, revision: 2 };
  const terminal = {
    ...earlier,
    revision: 3,
    guestMatch: {
      ...required(earlier.guestMatch),
      status: /** @type {const} */ ("surrendered"),
    },
  };
  services.readMatchSyncViaApi = async () => ({ ok: true, snapshot: terminal });
  h.matchClient.sendMove(input, hostMatch.fen, "invite");
  const delivery = required(h.events.deliveries[0]);
  h.instance.detachFromMatchSession();
  await settle();
  await delivery.flush();
  await settle();
  assert.equal(h.writes.counts().moves, 0);
  assert.equal(h.records.size, 0);
  await h.connect();
  const channel = required(h.events.matches.at(-1));
  channel.options.onSnapshot(earlier);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  channel.options.onSnapshot(terminal);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

for (const same of [true, false]) {
  for (const terminal of [true, false]) {
    test(`an older invitation restores a ${terminal ? "result" : "takeback"} only for the original guest (${same ? "same" : "different"} guest)`, async () => {
      const h = resultHarness();
      await h.connect();
      const channel = required(h.events.matches.at(-1));
      const initial = required(channel.options.initialSnapshot);
      const saved = {
        ...initial,
        revision: 3,
        ...(terminal
          ? {
              guestMatch: {
                ...required(initial.guestMatch),
                status: /** @type {const} */ ("surrendered"),
              },
            }
          : { hostMatch: whiteOpening(["l10,5;l9,4", "z"]) }),
      };
      channel.options.onSnapshot(saved);
      h.instance.detachFromMatchSession();
      await settle();
      h.setResponse(response(snapshot({ guestId: null })));
      await h.connect();
      assert.equal(h.matchClient.canSendMove("invite"), false);
      const guestId = same ? required(initial.guestPlayerId) : "another-guest";
      const paired = snapshot({ revision: 2, guestId });
      h.setResponse(response(paired));
      required(h.channel()).emit(paired);
      await settle();
      const current = required(h.events.matches.at(-1));
      const replacement = { ...initial, guestPlayerId: guestId };
      current.options.onSnapshot(replacement);
      assert.equal(h.matchClient.canSendMove("invite"), false);
      assert.equal(h.matchClient.isAwaitingMatchResult(), same && terminal);
      if (same) {
        current.options.onSnapshot(saved);
        assert.equal(h.matchClient.isAwaitingMatchResult(), false);
        assert.equal(h.matchClient.canSendMove("invite"), !terminal);
      } else {
        current.options.onSnapshot({
          ...replacement,
          revision: 3,
          guestMatch: null,
        });
        assert.equal(h.matchClient.canSendMove("invite"), false);
        current.options.onSnapshot({ ...replacement, revision: 4 });
        assert.equal(h.matchClient.canSendMove("invite"), true);
      }
      assert.deepEqual(h.events.errors, []);
      h.instance.detachFromMatchSession();
    });
  }
}

test("a finished journal with a corrupt checkpoint requires room confirmation before reopening", async (t) => {
  const scope = {
    loginUid: "login",
    inviteId: "invite",
    matchId: "invite",
    playerId: "host",
  };
  const key = moveDeliveryStorageKey(scope);
  const saved = JSON.stringify({
    version: 1,
    scope,
    pending: [],
    finished: true,
    confirmed: { fen: match.fen, flatMovesString: "" },
  });
  const records = new Map([
    [key, saved],
    [key + ":result", "{}"],
  ]);
  const h = harness({ records });
  t.after(() => h.instance.detachFromMatchSession());
  h.instance.connectToGame("login", "invite", false);
  await settle();
  const channel = required(h.events.matches.at(-1)).options;
  const current = required(channel.initialSnapshot);
  channel.onSnapshot(current);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(records.get(key), saved);
  h.services.readMatchSyncViaApi = async (_id, _round, _provider, options) => {
    assert.equal(options?.checkResult, true);
    return { ok: true, snapshot: current, unsealed: true };
  };
  const result = await channel.readMatches(new AbortController().signal);
  channel.onSnapshot(
    result.snapshot,
    false,
    result.unsealed ? result.snapshot : undefined,
  );
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(records.has(key), false);
  assert.equal(records.has(key + ":result"), false);
});

for (const reload of [false, true]) {
  test(`a finished move reply requests a missing result after ${reload ? "reload without a checkpoint" : "active reconnect"}`, async () => {
    const opening = whiteOpening(["l10,5;l9,4"]);
    const readMatch = () => opening;
    const original = harness({
      readMatch,
      submitMove: async () => {
        throw Object.assign(new Error("match-move-finished"), {
          code: "failed-precondition",
        });
      },
    });
    await original.connect();
    original.matchClient.sendMove("z", match.fen, "invite");
    await settle();
    const h = reload
      ? harness({ readMatch, records: new Map(original.records) })
      : original;
    if (reload) {
      original.instance.detachFromMatchSession();
      for (const key of h.records.keys())
        if (key.endsWith(":result")) h.records.delete(key);
      await h.connect();
    }
    const current = required(h.events.matches.at(-1)).options;
    const initial = required(current.initialSnapshot);
    assert.equal(h.matchClient.isAwaitingMatchResult(), true);
    assert.equal(current.needsBoardRepair?.(), true);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    current.onSnapshot({
      ...initial,
      revision: 3,
      guestMatch: { ...required(initial.guestMatch), status: "surrendered" },
    });
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(current.needsBoardRepair?.(), false);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    h.instance.detachFromMatchSession();
  });
}

test("Black can correct a rejected variant after White completed the opening turn", async () => {
  const inputs = [3, 4, 5, 6, 7].map((col) => `l10,${col};l9,${col}`);
  const game = new Game({ variant: "SwappedManaRows" });
  const guestMatch = {
    ...match,
    color: /** @type {const} */ ("black"),
    gameVariant: game.variant,
    fen: game.toFen(),
  };
  for (const input of inputs)
    assert.equal(game.playFen(input).kind, "complete");
  const hostMatch = {
    ...whiteOpening(inputs),
    gameVariant: game.variant,
    fen: game.toFen(),
  };
  const variants = /** @type {(string | undefined)[]} */ ([]);
  const h = harness({
    initial: response(snapshot(), { role: "guest", actorUid: "guest" }),
    readMatch: () => ({ ...match, color: "black" }),
    submitMove: async ({ inviteId, matchId, playerId, gameVariant }) => {
      variants.push(gameVariant);
      if (variants.length === 1)
        throw Object.assign(new Error("match-state-game-variant-conflict"), {
          code: "failed-precondition",
        });
      return {
        ok: true,
        outcome: "applied",
        inviteId,
        matchId,
        actorUid: playerId,
      };
    },
  });
  await h.connect();
  const channel = required(h.events.matches.at(-1)).options;
  const initial = required(channel.initialSnapshot);
  const classic = whiteOpening(inputs);
  channel.onSnapshot({ ...initial, revision: 2, hostMatch: classic });
  const action = "l0,5;l1,4";
  const oldGame = required(Game.fromFen(classic.fen));
  assert.equal(oldGame.playFen(action).kind, "complete");
  h.matchClient.sendMove(action, oldGame.toFen(), "invite");
  await settle();
  const current = required(h.events.matches.at(-1)).options;
  const other = new Game({ variant: game.variant });
  assert.equal(other.playFen("l10,3;l9,2").kind, "complete");
  current.onSnapshot({
    ...initial,
    revision: 3,
    hostMatch,
    guestMatch: { ...guestMatch, fen: other.toFen() },
  });
  assert.equal(h.matchClient.canSendMove("invite"), false);
  current.onSnapshot({ ...initial, revision: 4, hostMatch, guestMatch });
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.currentMatch()?.fen, guestMatch.fen);
  assert.equal(game.playFen(action).kind, "complete");
  h.matchClient.sendMove(action, game.toFen(), "invite");
  await settle();
  assert.deepEqual(variants, ["Classic", "SwappedManaRows"]);
  h.instance.detachFromMatchSession();
});

for (const [guestId, failCheckpoint] of /** @type {const} */ ([
  [null, false],
  ["another-guest", false],
  ["another-guest", true],
])) {
  test(`a queued move waits for its original players through a stale ${guestId ? "opponent" : "unpaired"} snapshot${failCheckpoint ? " after a failed checkpoint write" : ""}`, async () => {
    const input = "l10,5;l9,4";
    const opening = whiteOpening([input]);
    const original = harness({
      initial: response(snapshot({ revision: 3 })),
      submitMove: async () => new Promise(() => {}),
    });
    await original.connect();
    if (failCheckpoint) {
      const storage = original.storage;
      const { setItem } = storage;
      storage.setItem = (key, value) => {
        if (key.endsWith(":result")) throw new Error("storage-quota-exceeded");
        setItem(key, value);
      };
    }
    original.matchClient.sendMove(input, opening.fen, "invite");
    original.instance.detachFromMatchSession();
    await settle();
    let attempts = 0;
    const h = harness({
      initial: response(snapshot({ guestId })),
      records: new Map(original.records),
      submitMove: async ({ inviteId, matchId, playerId }) => {
        attempts++;
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
    });
    await h.connect();
    h.wake();
    await settle();
    assert.equal(attempts, 0);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.currentMatch(), undefined);
    assert.equal(required(h.events.deliveries[0]).needsPair, true);
    const paired = snapshot({ revision: 3 });
    h.setResponse(response(paired));
    if (guestId) {
      h.instance.detachFromMatchSession();
      await h.connect();
    } else {
      required(h.channel()).emit(paired);
      await settle();
      const channel = required(h.events.matches.at(-1)).options;
      channel.onSnapshot(
        required(required(original.events.matches[0]).options.initialSnapshot),
      );
      await settle();
    }
    assert.equal(attempts, 1);
    assert.equal(h.currentMatch()?.flatMovesString, input);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.records.size, 0);
    h.instance.detachFromMatchSession();
  });
}

for (const admission of ["complete", "partial", "awaiting an old result"]) {
  test(`a new guest gets a clean board after an unacknowledged move (${admission})`, async () => {
    const ack = Promise.withResolvers();
    const input = "l10,5;l9,4";
    const h = harness({ submitMove: async () => ack.promise });
    await h.connect();
    h.matchClient.sendMove(input, whiteOpening([input]).fen, "invite");
    const delivery = required(h.events.deliveries[0]);
    const partial = admission !== "complete";
    if (admission === "awaiting an old result")
      delivery.waitForResult(
        required(required(h.events.matches[0]).options.initialSnapshot),
      );
    const archive = [...h.records].find(([key]) => !key.endsWith(":result"));
    const flush = assert.rejects(delivery.flush(), /move-delivery-conflict/);
    h.instance.detachFromMatchSession();
    h.setResponse(
      response(snapshot({ revision: 2, guestId: "another-guest" })),
    );
    if (partial) h.setBootstrapMatch((pair) => ({ ...pair, guestMatch: null }));
    await h.connect();
    if (partial) {
      assert.equal(delivery.needsPair, true);
      assert.equal(h.matchClient.canSendMove("invite"), false);
      const channel = required(h.events.matches.at(-1)).options;
      channel.onSnapshot({
        ...required(channel.initialSnapshot),
        guestMatch: { ...match, color: "black" },
      });
    }
    ack.resolve({
      ok: true,
      inviteId: "invite",
      matchId: "invite",
      actorUid: "host",
      outcome: "applied",
    });
    await settle();
    await flush;
    assert.equal(delivery.hasPendingMoves, false);
    assert.equal(delivery.confirmedMoves, "");
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.records.size, 1);
    const [key, saved] = required(archive);
    assert.equal(h.records.get(key + ":conflict"), saved);
    h.instance.detachFromMatchSession();
  });
}

for (const action of ["surrender", "end"]) {
  test(`a guest change cancels ${action} waiting on the old pair's move`, async () => {
    const ack = Promise.withResolvers();
    const input = "l10,5;l9,4";
    let ends = 0;
    const h = harness({
      submitMove: async () => ack.promise,
      surrender: async () => ({ ok: true }),
      end: async ({ inviteId }) => {
        ends++;
        return {
          ok: true,
          inviteId,
          actorUid: "host",
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    await h.connect();
    h.matchClient.sendMove(input, whiteOpening([input]).fen, "invite");
    assert.equal(
      action === "surrender"
        ? h.matchClient.surrender()
        : h.matchClient.sendEndMatchIndicator(),
      true,
    );
    await settle();
    h.instance.detachFromMatchSession();
    h.setResponse(
      response(snapshot({ revision: 3, guestId: "another-guest" })),
    );
    await h.connect();
    ack.resolve({
      ok: true,
      inviteId: "invite",
      matchId: "invite",
      actorUid: "host",
      outcome: "applied",
    });
    await settle();
    h.wake();
    await settle();
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(ends, 0);
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    h.instance.detachFromMatchSession();
  });
}

for (const { trigger, lostReply, blocked, failedKey } of [
  { trigger: "an offline wake", lostReply: false },
  { trigger: "a lost reply", lostReply: true },
  {
    trigger: "a lost reply when storage returns without a wake",
    lostReply: true,
    blocked: true,
  },
  {
    trigger: "a lost reply and one failed journal read without a wake",
    lostReply: true,
    blocked: true,
    failedKey: "pending-moves:",
  },
  {
    trigger: "a lost reply and one failed End Match read without a wake",
    lostReply: true,
    blocked: true,
    failedKey: "pending-rematch-ends:",
  },
]) {
  for (const state of ["unconfirmed", "committed", "replaced guest"]) {
    test(`a detached move rechecks both seats once after ${trigger} (${state})`, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
      const reply = Promise.withResolvers();
      const input = "l10,5;l9,4";
      const moved = whiteOpening([input]);
      let attempts = 0;
      const h = harness({
        submitMove: async ({ inviteId, matchId, playerId }) => {
          attempts++;
          if (lostReply && attempts === 1) return reply.promise;
          return {
            ok: true,
            outcome: "applied",
            inviteId,
            matchId,
            actorUid: playerId,
          };
        },
      });
      const restore = blocked ? h.blockStorage() : null;
      if (restore) {
        h.instance.connectToGame("login", "invite", false);
        await settle();
      } else await h.connect();
      const delivery = required(h.events.deliveries[0]);
      t.after(() => delivery.pause());
      const services = h.services;
      const initial = required(
        required(h.events.matches[0]).options.initialSnapshot,
      );
      const pair = t.mock.fn(async () => ({
        ok: /** @type {const} */ (true),
        snapshot: {
          ...initial,
          revision: 2,
          hostMatch: state === "committed" ? moved : initial.hostMatch,
          guestPlayerId:
            state === "replaced guest"
              ? "another-guest"
              : initial.guestPlayerId,
        },
      }));
      services.readMatchSyncViaApi = pair;
      h.setOnline(lostReply);
      h.matchClient.sendMove(input, moved.fen, "invite");
      h.instance.detachFromMatchSession();
      await settle();
      assert.equal(attempts, Number(lostReply));
      assert.equal(pair.mock.callCount(), 0);
      let savedBeforeRetry = true;
      if (lostReply) {
        restore?.();
        if (failedKey) {
          const { getItem } = h.storage;
          h.storage.getItem = (key) => {
            if (!key.includes(failedKey)) return getItem(key);
            h.storage.getItem = getItem;
            throw new Error("storage-unavailable");
          };
        }
        reply.reject(new Error("network-error"));
        await settle();
        if (restore)
          savedBeforeRetry = h.records.has(
            moveDeliveryStorageKey(delivery.scope),
          );
        t.mock.timers.tick(3000);
      } else {
        h.setOnline(true);
        h.wake();
      }
      await settle();
      assert.equal(
        pair.mock.callCount(),
        1,
        "no history read after the lost reply",
      );
      assert.equal(
        attempts,
        Number(lostReply) + Number(state === "unconfirmed"),
      );
      assert.equal(h.events.matchReads.length, 1);
      assert.equal(delivery.hasPendingMoves, state === "replaced guest");
      assert.ok(savedBeforeRetry, "move missing before retry");
    });
  }
}
