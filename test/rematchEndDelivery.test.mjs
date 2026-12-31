import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  harness as game,
  match,
  response,
  settle as settleGame,
  snapshot,
} from "./fixtures/inviteSession.ts";
import { whiteOpening } from "./support/matchScenarios.ts";
import { orders } from "./support/recoveryOrders.ts";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import {
  RematchEndDelivery,
  REMATCH_END_STORAGE_PREFIX,
  rematchEndDeliveryStorageKey,
} from "../src/connection/rematchEndDelivery.ts";

const { MatchSyncApiError } = await import("../src/services/matchSyncApi.ts");
const { InviteMetadataApiError } =
  await import("../src/services/inviteMetadataApi.ts");
const { GameplayApiError } = await import("../src/services/gameplayApi.ts");

const record = {
  loginUid: "login",
  inviteId: "invite",
  matchId: "invite1",
  actorUid: "host",
  operationId: "00000000-0000-4000-8000-000000000001",
};
const key = rematchEndDeliveryStorageKey(record);
const nextRecord = {
  ...record,
  operationId: "00000000-0000-4000-8000-000000000002",
};

/** @typedef {ConstructorParameters<typeof RematchEndDelivery>[1]} Dependencies */
/** @returns {PromiseWithResolvers<void>} */
function deferred() {
  return Promise.withResolvers();
}

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

/** @param {{ entries?: Map<string, string>, online?: boolean, scope?: ConstructorParameters<typeof RematchEndDelivery>[0], storage?: Dependencies["storage"], submit?: Dependencies["submit"] }} [options] */
function harness(options = {}) {
  const entries = options.entries ?? new Map();
  /**
   * @type {import("../src/connection/rematchEndDelivery.ts").PendingRematchEnd[]}
   */
  const calls = [];
  /**
   * @type {import("../src/connection/rematchEndDelivery.ts").PendingRematchEnd[]}
   */
  const confirmed = [];
  /**
   * @type {Error[]}
   */
  const errors = [];
  /** @type {Map<number, { callback: () => void, delayMs: number }>} */
  const timers = new Map();
  let nextTimer = 0;
  let authorized = true;
  let online = options.online ?? true;
  /** @type {NonNullable<Dependencies["storage"]>} */
  const storage = {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
  };
  const delivery = new RematchEndDelivery(options.scope ?? record, {
    storage: options.storage === undefined ? storage : options.storage,
    isAuthorized: () => authorized,
    isOnline: () => online,
    findMoves: () => undefined,
    submit: async (value) => {
      calls.push(value);
      if (options.storage === undefined) {
        assert.equal(
          JSON.parse(required(entries.get(key))).record.operationId,
          value.operationId,
        );
      }
      return options.submit?.(value);
    },
    onError: (error) => errors.push(error),
    onSettled: (value) => confirmed.push(value),
    setTimer: (callback, delayMs) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delayMs });
      return id;
    },
    clearTimer: (id) => typeof id === "number" && timers.delete(id),
  });
  return {
    delivery,
    entries,
    calls,
    confirmed,
    errors,
    timers,
    setAuthorized: (/** @type {boolean} */ value) => (authorized = value),
    setOnline: (/** @type {boolean} */ value) => (online = value),
    fireTimer() {
      const [id, timer] = required(timers.entries().next().value);
      timers.delete(id);
      timer.callback();
      return timer.delayMs;
    },
  };
}

test("end persists before submission and clears only after confirmation", async () => {
  const pending = deferred();
  const h = harness({ submit: () => pending.promise });
  assert.equal(h.delivery.accept(record), true);
  assert.deepEqual(JSON.parse(required(h.entries.get(key))).record, record);
  assert.deepEqual(h.delivery.pending, record);
  assert.deepEqual(h.confirmed, []);
  required(pending.resolve)();
  await settle();
  assert.equal(h.delivery.pending, null);
  assert.equal(h.entries.has(key), false);
  assert.deepEqual(h.confirmed, [record]);
});

test("offline acceptance survives reload and resumes with the original operation", async () => {
  const initial = harness({ online: false });
  assert.equal(initial.delivery.accept(record), true);
  assert.equal(initial.calls.length, 0);
  const reloaded = harness({ entries: initial.entries });
  assert.deepEqual(reloaded.delivery.pending, record);
  assert.equal(reloaded.calls.length, 0);
  reloaded.delivery.refresh();
  await settle();
  assert.deepEqual(reloaded.calls, [record]);
  assert.equal(initial.entries.has(key), false);
});

test("repeated clicks and wake events keep one in-flight operation", async () => {
  const pending = deferred();
  const h = harness({ submit: () => pending.promise });
  h.delivery.accept(record);
  assert.equal(h.delivery.accept(nextRecord), true);
  h.delivery.refresh();
  h.delivery.refresh();
  assert.deepEqual(h.calls, [record]);
  assert.deepEqual(h.delivery.pending, record);
  required(pending.resolve)();
  await settle();
  assert.deepEqual(h.confirmed, [record]);
});

test("an action deferred by local evidence waits for a wake without scheduling a retry", async () => {
  let ready = false;
  const h = harness({ submit: async () => (ready ? undefined : "deferred") });
  assert.ok(h.delivery.accept(record));
  await settle();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.confirmed, []);
  assert.deepEqual(h.calls, [record]);
  ready = true;
  h.delivery.refresh();
  await settle();
  assert.deepEqual(h.calls, [record, record]);
  assert.deepEqual(h.confirmed, [record]);
  assert.equal(h.entries.size, 0);
});

test("a verified result arriving during deferral wakes the pending close once", async () => {
  const gate = deferred();
  let entered = false;
  const h = harness({
    submit: async () => {
      if (entered) return;
      entered = true;
      await gate.promise;
      return "deferred";
    },
  });
  assert.ok(h.delivery.accept(record));
  h.delivery.resumeDeferred();
  h.delivery.resumeDeferred();
  gate.resolve();
  await settle();
  assert.deepEqual(h.calls, [record, record]);
  assert.deepEqual(h.confirmed, [record]);
  assert.equal(h.timers.size, 0);
});

test("late recovery preserves an in-flight operation ID and retires its matching saved close", async () => {
  const saved = { ...pairedRecord, cancelPending: false };
  const local = { ...saved, operationId: nextRecord.operationId };
  const entries = new Map([
    [key, JSON.stringify({ version: 1, record: saved })],
  ]);
  let blocked = true;
  const gate = deferred();
  const h = harness({
    storage: {
      getItem(key) {
        if (blocked) throw new Error("storage-unavailable");
        return entries.get(key) ?? null;
      },
      setItem: (key, value) => entries.set(key, value),
      removeItem: (key) => entries.delete(key),
    },
    submit: () => gate.promise,
  });
  assert.ok(h.delivery.accept(local));
  blocked = false;
  h.delivery.attach();
  h.delivery.refresh();
  assert.deepEqual(h.calls, [local]);
  assert.equal(h.delivery.pending?.operationId, local.operationId);
  assert.equal(
    harness({ entries }).delivery.pending?.operationId,
    local.operationId,
  );
  gate.resolve();
  await settle();
  assert.deepEqual(h.confirmed, [local]);
  assert.equal(entries.has(key), false);
});

test("transient contention backs off without expiring or replacing intent", async () => {
  const error = Object.assign(new Error("invite-busy"), { code: "aborted" });
  const h = harness({ submit: () => Promise.reject(error) });
  h.delivery.accept(record);
  const delays = [];
  for (let attempt = 0; attempt < 9; attempt += 1) {
    await settle();
    assert.equal(h.timers.size, 1);
    assert.deepEqual(h.delivery.pending, record);
    delays.push(h.fireTimer());
  }
  await settle();
  assert.deepEqual(
    delays,
    [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000],
  );
  assert.equal(h.entries.has(key), true);
  assert.ok(h.calls.every((call) => call.operationId === record.operationId));
  h.delivery.pause();
});

test("intermittent verification failures and wakes preserve write backoff", async () => {
  let attempt = 0;
  const h = harness({
    submit: async () => {
      if (++attempt % 2 === 0) return { unverified: new TypeError("offline") };
      throw new TypeError("lost reply");
    },
  });
  h.delivery.accept(record);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    await settle();
    h.delivery.refresh();
    assert.equal(h.fireTimer(), delay);
    await settle();
    if (delay === 4000) h.delivery.refresh();
    else assert.equal(h.fireTimer(), 1000);
  }
  await settle();
  h.delivery.confirm();
  attempt = 0;
  h.delivery.accept(nextRecord);
  await settle();
  assert.equal(required(h.timers.values().next().value).delayMs, 1000);
  h.delivery.pause();
});

const pairedRecord = { ...record, opponentUid: "guest", inviteRevision: 3 };
const current = { hostId: "host", guestId: "guest", revision: 3 };
const incomplete = { ...current, guestId: null };

/** @param {ReturnType<typeof game>} h */
function hideStorage(h) {
  const { window } = h.instance["services"];
  const storage = window.sessionStorage;
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("storage-unavailable");
    },
  });
  return () =>
    Object.defineProperty(window, "sessionStorage", { value: storage });
}

for (const saved of ["empty", "matching checkpoint"]) {
  test(`restoring ${saved} during resignation and End Match keeps the opening in flight`, async (t) => {
    const ack = deferred();
    const h = game({
      submitMove: async ({ inviteId, matchId, playerId }) => {
        await ack.promise;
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
      ack.resolve();
      h.pauseEnds();
      h.instance.detachFromMatchSession();
    });
    const api = h.instance["services"];
    const submit = t.mock.method(api, "submitMoveViaApi");
    const end = t.mock.method(api, "endRematchViaApi");
    const restore = hideStorage(h);
    h.instance.connectToGame(record.loginUid, record.inviteId, false);
    await settleGame();
    const move = "l10,5;l9,4";
    h.instance.sendMove(move, whiteOpening([move]).fen, record.inviteId);
    await settleGame();
    assert.equal(h.instance.surrender(), true);
    const completion = h.instance.finishMatch();
    assert.equal(h.instance.sendEndMatchIndicator(), true);
    await settleGame();
    assert.equal(submit.mock.callCount(), 1);
    if (saved !== "empty") {
      const pending = required(
        h.instance["rematchEndDeliveries"].get(key)?.pending,
      );
      assert.ok(pending.checkpoint);
      h.records.set(key, JSON.stringify({ version: 1, record: pending }));
    }
    restore();
    h.wake();
    await settleGame();
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(h.events.surrenders.length, 0);
    assert.equal(end.mock.callCount(), 0);
    ack.resolve();
    await completion;
    await settleGame();
    assert.equal(h.events.surrenders.length, 1);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

test("Play Again restores a saved End Match before accepting a proposal", async (t) => {
  const pending = {
    ...pairedRecord,
    matchId: record.inviteId,
    cancelPending: false,
  };
  const h = game({
    records: new Map([[key, JSON.stringify({ version: 1, record: pending })]]),
    initial: response(snapshot(current)),
    readMatch: () => ({ ...match, status: "surrendered" }),
  });
  t.after(() => {
    h.pauseEnds();
    h.instance.detachFromMatchSession();
  });
  const api = h.instance["services"];
  const restore = hideStorage(h);
  const send = t.mock.method(api, "endRematchViaApi");
  const accepted = t.mock.fn();
  Object.assign(api.navigator, { onLine: false });
  h.instance.connectToGame(record.loginUid, record.inviteId, false);
  await settleGame();
  assert.equal(h.currentMatch()?.status, "surrendered");
  restore();
  assert.equal(h.instance.sendRematchProposal(accepted), false);
  await settleGame();
  assert.equal(accepted.mock.callCount(), 0);
  assert.equal(h.instance.rematchSeriesEndIsIndicated(), true);
  assert.equal(h.events.ui.includes("ended"), true);
  assert.equal(send.mock.callCount(), 0);
  Object.assign(api.navigator, { onLine: true });
  h.wake();
  await settleGame();
  assert.equal(h.events.ui.includes("proposal-request"), false);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(
    send.mock.calls[0]?.arguments[0].operationId,
    pending.operationId,
  );
  assert.equal(h.pendingEnd(), null);
});

for (const cancelPending of [true, false]) {
  const pending = {
    ...pairedRecord,
    matchId: cancelPending ? record.matchId : record.inviteId,
    cancelPending,
  };
  const obsolete = cancelPending ? "cancellation" : "close";
  const approved = { state: /** @type {const} */ ("open"), indices: [1] };
  const options = {
    initial: response(
      snapshot({
        revision: 4,
        hostRematches: approved,
        guestRematches: approved,
      }),
    ),
    readMatch: () => ({
      ...match,
      status: /** @type {const} */ ("surrendered"),
    }),
  };
  const start = () =>
    game({
      ...options,
      records: new Map([
        [key, JSON.stringify({ version: 1, record: pending })],
      ]),
    });

  test(`a fresh End Match click replaces a newly readable obsolete ${obsolete}`, async (t) => {
    const h = start();
    t.after(() => {
      h.pauseEnds();
      h.instance.detachFromMatchSession();
    });
    const restore = hideStorage(h);
    const send = t.mock.method(h.instance["services"], "endRematchViaApi");
    h.instance.connectToGame(record.loginUid, record.inviteId, false);
    await settleGame();
    assert.equal(h.context()?.matchId, record.matchId);
    assert.equal(h.currentMatch()?.status, "surrendered");
    assert.equal(send.mock.callCount(), 0);
    restore();
    assert.equal(h.instance.sendEndMatchIndicator(), true);
    await settleGame();
    assert.equal(send.mock.callCount(), 1);
    const request = required(send.mock.calls[0]).arguments[0];
    assert.equal(request.inviteId, record.inviteId);
    assert.equal(request.approvedMatchId, record.matchId);
    assert.equal(request.pendingMatchId, undefined);
    assert.ok(request.operationId);
    assert.notEqual(request.operationId, pending.operationId);
    assert.equal(h.pendingEnd(), null);
  });

  test(`an offline End Match survives reload when an obsolete ${obsolete} becomes readable after the click`, async (t) => {
    const h = start();
    t.after(() => h.instance.detachFromMatchSession());
    Object.assign(h.instance["services"].navigator, { onLine: false });
    const restore = hideStorage(h);
    h.instance.connectToGame(record.loginUid, record.inviteId, false);
    await settleGame();
    assert.equal(h.instance.sendEndMatchIndicator(), true);
    const accepted = required(
      h.instance["rematchEndDeliveries"].get(key)?.pending,
    );
    restore();
    h.wake();
    await settleGame();
    assert.deepEqual(h.pendingEnd(), accepted);
    const reload = game({ ...options, records: new Map(h.records) });
    t.after(reload.pauseEnds);
    const send = t.mock.method(reload.instance["services"], "endRematchViaApi");
    reload.wake();
    await settleGame();
    assert.equal(send.mock.callCount(), 1);
    assert.equal(
      send.mock.calls[0]?.arguments[0].operationId,
      accepted.operationId,
    );
    assert.equal(reload.pendingEnd(), null);
  });
}

for (const cancelPending of [false, true]) {
  test(`a late ${cancelPending ? "cancellation" : "close"} preserves newer or unrelated requests`, () => {
    const cancellation = { ...pairedRecord, cancelPending: true };
    for (const saved of [
      { ...cancellation, inviteRevision: 5 },
      { ...cancellation, actorUid: "other" },
      { ...cancellation, opponentUid: "other" },
      { ...cancellation, matchId: "invite3" },
      ...(cancelPending ? [{ ...pairedRecord, cancelPending: false }] : []),
    ]) {
      const h = game({
        records: new Map([
          [key, JSON.stringify({ version: 1, record: saved })],
        ]),
      });
      Object.assign(h.instance["services"].navigator, { onLine: false });
      const restore = hideStorage(h);
      const delivery = h.instance["getRematchEndDelivery"](
        record.loginUid,
        record.inviteId,
      );
      assert.ok(
        delivery.accept({
          ...nextRecord,
          matchId: cancelPending ? "invite2" : record.matchId,
          opponentUid: "guest",
          inviteRevision: 4,
          cancelPending,
        }),
      );
      restore();
      h.wake();
      assert.deepEqual(h.pendingEnd(), saved);
      delivery.confirm();
      assert.deepEqual(h.pendingEnd(), saved);
    }
  });
}

for (const { legacy, next, send } of [
  { legacy: false, next: "approval", send: false },
  { legacy: false, next: "opponent proposal", send: true },
  { legacy: false, next: "own proposal", send: true },
  { legacy: true, next: "opponent proposal", send: true },
  { legacy: true, next: "own proposal", send: false },
]) {
  test(`a ${legacy ? "legacy" : "saved"} End Match ${send ? "survives" : "retires on"} the next round's ${next}`, async (t) => {
    const pending = legacy ? record : { ...pairedRecord, cancelPending: false };
    const h = game({
      records: new Map([
        [key, JSON.stringify({ version: 1, record: pending })],
      ]),
      initial: response(
        snapshot({
          revision: 4,
          hostRematches: {
            state: "open",
            indices: next === "opponent proposal" ? [1] : [1, 2],
          },
          guestRematches: {
            state: "open",
            indices: next === "own proposal" ? [1] : [1, 2],
          },
        }),
      ),
      readMatch: () => ({ ...match, status: "surrendered" }),
    });
    t.after(() => h.pauseEnds());
    const end = t.mock.method(h.instance["services"], "endRematchViaApi");
    h.wake();
    await settleGame();
    assert.equal(h.pendingEnd(), null);
    assert.deepEqual(
      end.mock.calls.map(({ arguments: [request] }) => request),
      send
        ? [
            {
              inviteId: record.inviteId,
              operationId: record.operationId,
              approvedMatchId: record.matchId,
            },
          ]
        : [],
    );
  });
}

for (const reload of [false, true]) {
  test(`legacy End Match rechecks the player's newer proposal on ${reload ? "reload" : "retry"}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const approved = { state: /** @type {const} */ ("open"), indices: [1] };
    const initial = response(
      snapshot({ hostRematches: approved, guestRematches: approved }),
    );
    const next = response(
      snapshot({
        revision: 2,
        hostRematches: { ...approved, indices: [1, 2] },
        guestRematches: approved,
      }),
    );
    const records = new Map([[key, JSON.stringify({ version: 1, record })]]);
    const send = t.mock.fn(async () => {
      throw new TypeError("lost reply");
    });
    const options = {
      records,
      end: send,
      readMatch: () => ({
        ...match,
        status: /** @type {const} */ ("surrendered"),
      }),
    };
    const h = game({ ...options, initial });
    t.after(h.pauseEnds);
    h.wake();
    await settleGame();
    assert.equal(send.mock.callCount(), 1);
    if (reload) {
      h.pauseEnds();
      const fresh = game({ ...options, initial: next });
      t.after(fresh.pauseEnds);
      fresh.wake();
    } else {
      h.setResponse(next);
      t.mock.timers.tick(1_000);
    }
    await settleGame();
    assert.equal(send.mock.callCount(), 1);
    assert.equal(h.pendingEnd(), null);
  });
}

test("an obsolete cancellation retires only when the player has advanced past its target", async (t) => {
  const pending = { ...record, matchId: "invite2", cancelPending: true };
  const proposed = { state: /** @type {const} */ ("open"), indices: [1] };
  const h = game({
    initial: response(
      snapshot({ hostRematches: proposed, guestRematches: proposed }),
    ),
    records: new Map([[key, JSON.stringify({ version: 1, record: pending })]]),
    readMatch: () => ({ ...match, status: "surrendered" }),
  });
  t.after(() => {
    h.pauseEnds();
    h.instance.detachFromMatchSession();
  });
  const send = t.mock.method(h.instance["services"], "endRematchViaApi");
  await h.connect();
  assert.deepEqual(h.pendingEnd(), pending);
  const advanced = snapshot({
    revision: 2,
    hostRematches: { ...proposed, indices: [1, 3] },
    guestRematches: proposed,
  });
  h.setResponse(response(advanced));
  required(h.channel()).emit(advanced);
  await settleGame();
  assert.equal(h.pendingEnd(), null);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(h.instance.sendEndMatchIndicator(), true);
  await settleGame();
  assert.equal(send.mock.callCount(), 1);
  assert.notEqual(
    send.mock.calls[0]?.arguments[0].operationId,
    pending.operationId,
  );
});

for (const { scenario, legacy, approveFirst, full } of [
  { scenario: "a newer proposal replaces an obsolete cancellation" },
  { scenario: "legacy cancellation is restored before approval", legacy: true },
  {
    scenario: "storage fills up before a legacy cancellation is restored",
    legacy: true,
    full: true,
  },
  {
    scenario: "legacy cancellation is restored after approval",
    legacy: true,
    approveFirst: true,
  },
]) {
  test(`proposal cancellation across reload when ${scenario}`, async (t) => {
    const saved = legacy ? record : { ...pairedRecord, cancelPending: true };
    const proposed = snapshot({
      revision: legacy ? 3 : 5,
      hostRematches: { state: "open", indices: legacy ? [1] : [1, 2] },
      guestRematches: { state: "open", indices: legacy ? [] : [1] },
    });
    const h = game({
      initial: response(proposed),
      records: new Map([[key, JSON.stringify({ version: 1, record: saved })]]),
    });
    t.after(() => h.instance.detachFromMatchSession());
    const api = h.instance["services"];
    const storage = api.window.sessionStorage;
    const { getItem, setItem } = storage;
    if (full)
      storage.setItem = (name, value) => {
        if (name === key) throw new DOMException("full", "QuotaExceededError");
        setItem(name, value);
      };
    const restore = approveFirst
      ? hideStorage(h)
      : () => {
          storage.getItem = getItem;
        };
    if (!approveFirst)
      storage.getItem = (name) => {
        if (name === key) throw new Error("storage-unavailable");
        return getItem(name);
      };
    h.instance.connectToGame(record.loginUid, record.inviteId, false);
    await settleGame();
    assert.equal(h.context()?.matchId, legacy ? record.matchId : "invite2");
    Object.assign(api.navigator, { onLine: false });
    assert.equal(h.instance.sendEndMatchIndicator(true), true);
    const accepted = required(
      h.instance["rematchEndDeliveries"].get(key)?.pending,
    );
    const latest = legacy
      ? { ...proposed, revision: 4, guestRematches: proposed.hostRematches }
      : proposed;
    const approve = async () => {
      h.setResponse(response(latest));
      required(h.channel()).emit(latest);
      await settleGame();
    };
    if (approveFirst) {
      await approve();
      h.instance.detachFromMatchSession();
      await settleGame();
    }
    restore();
    h.wake();
    await settleGame();
    if (legacy && !approveFirst) {
      if (full) {
        assert.equal(h.pendingEnd(), null);
        assert.equal(
          h.instance["rematchEndDeliveries"].get(key)?.pending?.cancelPending,
          true,
        );
      } else {
        assert.equal(h.pendingEnd()?.cancelPending, true);
        assert.equal(h.pendingEnd()?.operationId, saved.operationId);
      }
      await approve();
    }
    assert.deepEqual(h.pendingEnd(), legacy ? null : accepted);
    const reload = game({
      initial: response(latest),
      records: new Map(h.records),
      readMatch: () => ({ ...match, status: "surrendered" }),
    });
    t.after(reload.pauseEnds);
    const send = t.mock.method(reload.instance["services"], "endRematchViaApi");
    reload.wake();
    await settleGame();
    assert.deepEqual(
      send.mock.calls.map(({ arguments: [request] }) => request),
      legacy
        ? []
        : [
            {
              inviteId: record.inviteId,
              pendingMatchId: "invite2",
              operationId: accepted.operationId,
            },
          ],
    );
    assert.equal(reload.pendingEnd(), null);
  });
}

for (const full of [false, true]) {
  for (const events of orders(["storage", "revision", "approval"])) {
    test(`a legacy cancellation remains conditional across ${events.join(", ")}${full ? " at quota" : ""}`, async (t) => {
      const saved = { ...pairedRecord, inviteRevision: 5 };
      const proposed = snapshot({
        revision: 3,
        hostRematches: { state: "open", indices: [1] },
      });
      const h = game({
        initial: response(proposed),
        records: new Map([
          [key, JSON.stringify({ version: 1, record: saved })],
        ]),
      });
      t.after(() => h.instance.detachFromMatchSession());
      const api = h.instance["services"];
      const storage = api.window.sessionStorage;
      const { getItem, setItem } = storage;
      storage.getItem = (name) => {
        if (name === key) throw new Error("storage-unavailable");
        return getItem(name);
      };
      if (full)
        storage.setItem = (name, value) => {
          if (name === key)
            throw new DOMException("full", "QuotaExceededError");
          setItem(name, value);
        };
      Object.assign(api.navigator, { onLine: false });
      h.instance.connectToGame(record.loginUid, record.inviteId, false);
      await settleGame();
      assert.equal(h.instance.sendEndMatchIndicator(true), true);
      const latest = { ...proposed, revision: 5 };
      const approved = {
        ...latest,
        revision: 6,
        guestRematches: latest.hostRematches,
      };
      const seen = new Set();
      const channel = required(h.channel());
      const close = t.mock.method(api, "endRematchViaApi");
      let beforeApproval;
      for (const event of events) {
        seen.add(event);
        if (event === "storage") storage.getItem = getItem;
        else {
          h.setResponse(response(seen.has("approval") ? approved : latest));
          channel.emit(event === "approval" ? approved : latest);
        }
        h.wake();
        await settleGame();
        assert.equal(close.mock.callCount(), 0);
        if (!seen.has("storage")) continue;
        if (seen.has("approval")) assert.equal(h.pendingEnd(), null);
        else if (!seen.has("revision")) assert.deepEqual(h.pendingEnd(), saved);
        else {
          assert.deepEqual(
            h.pendingEnd(),
            full ? null : { ...saved, cancelPending: true },
          );
          beforeApproval = new Map(h.records);
        }
      }
      const reload = game({
        initial: response(approved),
        records: beforeApproval ?? new Map(h.records),
        readMatch: () => ({ ...match, status: "surrendered" }),
      });
      t.after(reload.pauseEnds);
      const end = t.mock.method(
        reload.instance["services"],
        "endRematchViaApi",
      );
      reload.wake();
      await settleGame();
      assert.equal(end.mock.callCount(), 0);
      assert.equal(reload.pendingEnd(), null);
    });
  }
}

for (const failure of ["sessionStorage", "getItem", "End Match lookup"]) {
  test(`confirmed proposal cancellations release detached games with unavailable ${failure}`, async () => {
    const h = game({ wagers: {} });
    const api = h.instance["services"];
    if (failure === "sessionStorage") hideStorage(h);
    else {
      const { getItem } = api.window.sessionStorage;
      api.window.sessionStorage.getItem = (key) => {
        if (failure === "getItem" || key.includes("pending-rematch-ends:"))
          throw new Error("storage-unavailable");
        return getItem(key);
      };
    }
    const send = api.endRematchViaApi;
    api.endRematchViaApi = async (request, ...args) => ({
      ...(await send(request, ...args)),
      inviteId: request.inviteId,
    });
    for (const inviteId of ["gamea", "gameb", "gamec"]) {
      h.setResponse(
        response(
          snapshot({
            inviteId,
            hostRematches: { state: "open", indices: [1] },
          }),
        ),
      );
      h.instance.connectToGame(record.loginUid, inviteId, false);
      await settleGame();
      assert.equal(h.instance.sendEndMatchIndicator(true), true);
      await settleGame();
      assert.equal(h.instance.rematchSeriesEndIsIndicated(), true);
      h.instance.detachFromMatchSession();
      await settleGame();
    }
    assert.equal(h.instance["rematchEndDeliveries"].size, 0);
    assert.equal(h.instance["journals"]["deliveries"].size, 0);
  });
}

test("approvals during a storage outage release detached games and retire only the hidden legacy cancellations", async (t) => {
  const records = new Map([[REMATCH_END_STORAGE_PREFIX + "invalid", ""]]);
  const h = game({
    wagers: {},
    records,
    end: async () => {
      throw new GameplayApiError(
        "failed-precondition",
        "rematch-no-longer-pending",
      );
    },
  });
  const storage = h.instance["services"].window.sessionStorage;
  const get = t.mock.method(storage, "getItem");
  const restore = hideStorage(h);
  const end = t.mock.method(h.instance["services"], "endRematchViaApi");
  for (const inviteId of ["gamea", "gameb", "gamec"]) {
    if (inviteId !== "gamec") {
      const legacy = { ...record, inviteId, matchId: inviteId + "1" };
      records.set(
        rematchEndDeliveryStorageKey(legacy),
        JSON.stringify({ version: 1, record: legacy }),
      );
    }
    h.setResponse(
      response(
        snapshot({ inviteId, hostRematches: { state: "open", indices: [1] } }),
      ),
    );
    h.instance.connectToGame(record.loginUid, inviteId, false);
    await settleGame();
    assert.equal(h.instance.sendEndMatchIndicator(true), true);
    await settleGame();
    h.instance.detachFromMatchSession();
    await settleGame();
  }
  assert.equal(h.instance["rematchEndDeliveries"].size, 0);
  restore();
  h.wake();
  await settleGame();
  assert.deepEqual(
    [...records.keys()],
    [REMATCH_END_STORAGE_PREFIX + "invalid"],
  );
  assert.equal(end.mock.callCount(), 3);
  const count = get.mock.callCount();
  h.wake();
  await settleGame();
  assert.equal(get.mock.callCount(), count);
  assert.equal(h.instance["rematchEndDeliveries"].size, 0);
});

test("a detached stale close clears its journal without retrying against the new round", async (t) => {
  const approved = { state: /** @type {const} */ ("open"), indices: [1] };
  const pending = { ...pairedRecord, cancelPending: false };
  const h = game({
    initial: response(
      snapshot({
        revision: 4,
        hostRematches: approved,
        guestRematches: approved,
      }),
    ),
    records: new Map([[key, JSON.stringify({ version: 1, record: pending })]]),
    end: async () => {
      throw new GameplayApiError(
        "failed-precondition",
        "rematch-target-changed",
      );
    },
  });
  t.after(h.pauseEnds);
  const send = t.mock.method(h.instance["services"], "endRematchViaApi");
  h.wake();
  await settleGame();
  assert.equal(h.pendingEnd(), null);
  h.wake();
  await settleGame();
  assert.deepEqual(
    send.mock.calls.map(({ arguments: [request] }) => request),
    [
      {
        inviteId: pending.inviteId,
        operationId: pending.operationId,
        approvedMatchId: pending.matchId,
      },
    ],
  );
  assert.equal(h.instance["rematchEndDeliveries"].size, 0);
  assert.deepEqual(h.events.errors, []);
});

test("approval during a detached cancellation still retires the hidden legacy request", async (t) => {
  const receipt = deferred();
  const proposal = { state: /** @type {const} */ ("open"), indices: [1] };
  const h = game({
    initial: response(snapshot({ hostRematches: proposal, revision: 3 })),
    records: new Map([[key, JSON.stringify({ version: 1, record })]]),
    end: async () => {
      await receipt.promise;
      throw new GameplayApiError(
        "failed-precondition",
        "rematch-no-longer-pending",
      );
    },
  });
  const restore = hideStorage(h);
  const end = t.mock.method(h.instance["services"], "endRematchViaApi");
  h.instance.connectToGame(record.loginUid, record.inviteId, false);
  await settleGame();
  assert.equal(h.instance.sendEndMatchIndicator(true), true);
  await settleGame();
  assert.equal(end.mock.calls[0]?.arguments[0].pendingMatchId, record.matchId);
  h.instance.detachFromMatchSession();
  h.setResponse(
    response(
      snapshot({
        hostRematches: proposal,
        guestRematches: proposal,
        revision: 4,
      }),
    ),
  );
  receipt.resolve();
  await settleGame();
  restore();
  h.wake();
  await settleGame();
  assert.equal(end.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
  assert.equal(h.instance["rematchEndDeliveries"].size, 0);
});

for (const trigger of ["on click", "after reload", "on storage recovery"]) {
  test(`proposal cancellation checks only metadata ${trigger}`, async (t) => {
    const receipt = deferred();
    const pending = { ...pairedRecord, cancelPending: true };
    const h = game({
      initial: response(
        snapshot({
          revision: 3,
          hostRematches: { state: "open", indices: [1] },
        }),
      ),
      records:
        trigger === "on click"
          ? new Map()
          : new Map([[key, JSON.stringify({ version: 1, record: pending })]]),
    });
    t.after(() => {
      receipt.resolve();
      h.pauseEnds();
      h.instance.detachFromMatchSession();
    });
    if (trigger === "on click") await h.connect();
    if (trigger === "on storage recovery") {
      const restore = hideStorage(h);
      h.instance.connectToGame(record.loginUid, record.inviteId, false);
      await settleGame();
      restore();
    }
    const api = h.instance["services"];
    const open = t.mock.method(h.instance["journals"], "open");
    const single = t.mock.method(api, "readMatchSnapshotViaApi");
    const pair = t.mock.method(api, "readMatchSyncViaApi");
    const metadata = t.mock.method(api, "readInviteMetadataViaApi");
    const send = api.endRematchViaApi;
    api.endRematchViaApi = async (...args) => {
      await receipt.promise;
      return send(...args);
    };
    const end = t.mock.method(api, "endRematchViaApi");
    if (trigger === "after reload") h.wake();
    else assert.equal(h.instance.sendEndMatchIndicator(true), true);
    const operationId =
      trigger === "on click"
        ? required(h.pendingEnd()).operationId
        : record.operationId;
    await settleGame();
    assert.equal(end.mock.callCount(), 1);
    assert.deepEqual(end.mock.calls[0]?.arguments[0], {
      operationId,
      inviteId: record.inviteId,
      pendingMatchId: record.matchId,
    });
    assert.equal(metadata.mock.callCount(), 1);
    assert.equal(single.mock.callCount(), 0);
    assert.equal(pair.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    receipt.resolve();
    await settleGame();
    assert.equal(h.pendingEnd(), null);
  });
}

/** @param {import("node:test").TestContext} t @param {number[]} delays @param {() => number} count @param {() => void} [wake] */
async function checkRetryDelays(t, delays, count, wake) {
  for (const [index, delay] of delays.entries()) {
    wake?.();
    t.mock.timers.tick(delay - 1);
    await settleGame();
    assert.equal(count(), index + 1);
    t.mock.timers.tick(1);
    await settleGame();
    assert.equal(count(), index + 2);
  }
}

for (const cancelPending of [false, true]) {
  test(`${cancelPending ? "proposal cancellation" : "End Match"} shares one retry budget across incomplete metadata and HTTP failures`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const pending = {
      ...pairedRecord,
      matchId: cancelPending ? record.matchId : record.inviteId,
      cancelPending,
    };
    const h = game({
      records: new Map([
        [key, JSON.stringify({ version: 1, record: pending })],
      ]),
      read(attempt) {
        if (attempt === 1) return response(snapshot(incomplete));
        if (attempt === 3) return response(snapshot({ revision: 2 }));
        if (attempt <= 4)
          throw new InviteMetadataApiError("http-503", 503, 10_000);
        return response(
          snapshot({
            ...current,
            hostRematches: { state: "open", indices: cancelPending ? [1] : [] },
          }),
        );
      },
    });
    t.after(() => h.pauseEnds());
    const end = t.mock.method(h.instance["services"], "endRematchViaApi");
    h.wake();
    await settleGame();
    await checkRetryDelays(
      t,
      [1_000, 10_000, 4_000],
      () => h.events.reads.length,
    );
    t.mock.timers.tick(60_000);
    await settleGame();
    assert.equal(h.events.reads.length, 4);
    assert.equal(end.mock.callCount(), 0);
    assert.deepEqual(h.pendingEnd(), pending);
    h.wake();
    await settleGame();
    assert.equal(h.events.reads.length, 5);
    assert.equal(end.mock.callCount(), 1);
    assert.deepEqual(end.mock.calls[0]?.arguments[0], {
      inviteId: record.inviteId,
      operationId: record.operationId,
      ...(cancelPending
        ? { pendingMatchId: pending.matchId }
        : { approvedMatchId: pending.matchId }),
    });
    assert.equal(h.pendingEnd(), null);
  });
}

test("only a guest replacement newer than the last observed pair retires End Match", () => {
  const h = harness({ online: false });
  h.delivery.accept(pairedRecord);
  const saved = h.entries.get(key);
  const replaced = { ...current, guestId: "other" };
  assert.equal(h.delivery.reconcilePlayers(replaced), false);
  assert.equal(h.delivery.pending?.operationId, pairedRecord.operationId);
  assert.equal(h.entries.get(key), saved);
  assert.equal(h.delivery.reconcilePlayers({ ...current, revision: 6 }), true);
  for (const revision of [4, 6]) {
    assert.equal(h.delivery.reconcilePlayers({ ...replaced, revision }), false);
    assert.equal(h.delivery.pending?.operationId, pairedRecord.operationId);
  }
  assert.equal(
    h.delivery.reconcilePlayers({ ...replaced, revision: 7 }),
    false,
  );
  assert.equal(h.delivery.pending, null);
  assert.deepEqual(h.calls, []);
  assert.equal(h.entries.has(key), false);
});

test("reload keeps the latest verified pair while an older End Match read is in flight", async (t) => {
  const read = deferred();
  const previous = response(snapshot({ revision: 4, guestId: "previous" }));
  const h = game({
    read: async (attempt) => {
      if (attempt === 1) return response(snapshot(current));
      await read.promise;
      return previous;
    },
  });
  t.after(() => {
    h.pauseEnds();
    h.instance.detachFromMatchSession();
    read.resolve();
  });
  await h.connect();
  assert.equal(h.instance.sendEndMatchIndicator(), true);
  const pending = required(h.pendingEnd());
  await settleGame();
  assert.equal(h.events.reads.length, 2);
  const latest = snapshot({ revision: 6 });
  required(h.channel()).emit(latest);
  const sends = /** @type {string[]} */ ([]);
  const reload = game({
    records: new Map(h.records),
    initial: previous,
    end: ({ operationId, inviteId }) => {
      sends.push(operationId);
      return {
        ok: true,
        actorUid: "host",
        inviteId,
        rematches: { state: "ended", indices: [] },
      };
    },
  });
  t.after(() => {
    reload.pauseEnds();
    reload.instance.detachFromMatchSession();
  });
  await reload.connect();
  assert.deepEqual(reload.pendingEnd(), { ...pending, inviteRevision: 6 });
  assert.deepEqual(sends, []);
  reload.setResponse(response(latest));
  reload.wake();
  await settleGame();
  assert.deepEqual(sends, [pending.operationId]);
  assert.equal(reload.pendingEnd(), null);
  assert.equal(reload.instance.rematchSeriesEndIsIndicated(), false);
});

test("a newer paired revision cannot overwrite a settled or superseding end", () => {
  for (const newer of [
    "",
    JSON.stringify({ version: 1, record: nextRecord }),
    JSON.stringify({
      version: 1,
      record: { ...pairedRecord, inviteRevision: 6 },
    }),
  ]) {
    const h = harness({ online: false });
    h.delivery.accept(pairedRecord);
    h.entries.set(key, newer);
    h.delivery.reconcilePlayers({ ...current, revision: 4 });
    assert.equal(h.entries.get(key), newer);
  }
});

test("saving a newer paired revision preserves the previous intent on quota failure", () => {
  const saved = JSON.stringify({ version: 1, record: pairedRecord });
  const entries = new Map([[key, saved]]);
  const quota = new DOMException("storage full", "QuotaExceededError");
  let full = true;
  const h = harness({
    online: false,
    storage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, text) => {
        if (full) throw quota;
        entries.set(key, text);
      },
      removeItem: (key) => entries.delete(key),
    },
  });
  for (const revision of [3, 4, 4])
    h.delivery.reconcilePlayers({ ...current, revision });
  assert.deepEqual(h.errors, [quota]);
  assert.equal(h.delivery.pending?.inviteRevision, 4);
  assert.equal(entries.get(key), saved);
  full = false;
  h.delivery.refresh();
  const reopened = harness({ online: false, entries });
  assert.equal(reopened.delivery.pending?.inviteRevision, 4);
  reopened.delivery.reconcilePlayers({
    ...current,
    revision: 4,
    guestId: "previous",
  });
  assert.equal(
    reopened.delivery.pending?.operationId,
    pairedRecord.operationId,
  );
});

test("an incomplete pair retries the same End Match intent with a bounded backoff", async () => {
  const h = harness({
    submit: async () => {
      if (!h.delivery.reconcilePlayers(incomplete)) return { unverified: null };
    },
  });
  h.delivery.accept(pairedRecord);
  await settle();
  for (const delay of [1_000, 2_000, 4_000]) {
    assert.equal(h.delivery.reconcilePlayers(incomplete), false);
    assert.equal(h.timers.size, 1);
    assert.equal(h.fireTimer(), delay);
    await settle();
  }
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.calls, Array(4).fill(pairedRecord));
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.delivery.pending, pairedRecord);
  assert.deepEqual(
    JSON.parse(required(h.entries.get(key))).record,
    pairedRecord,
  );
  h.delivery.refresh();
  await settle();
  assert.equal(h.calls.length, 5);
  assert.equal(h.fireTimer(), 1_000);
  await settle();
  h.delivery.pause();
});

for (const event of ["timer", "wake", "verified pair", "new opponent"]) {
  test(`a stale End Match read recovers once on ${event}`, async () => {
    let first = true;
    const h = harness({
      submit: async () => {
        const metadata = first ? { ...current, revision: 2 } : current;
        first = false;
        if (!h.delivery.reconcilePlayers(metadata)) return { unverified: null };
      },
    });
    h.delivery.accept(pairedRecord);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.timers.size, 1);
    if (event === "timer") h.fireTimer();
    else if (event === "wake") h.delivery.refresh();
    else if (event === "verified pair") h.delivery.reconcilePlayers(current);
    else
      h.delivery.reconcilePlayers({ ...current, revision: 4, guestId: "new" });
    await settle();
    assert.equal(h.calls.length, event === "new opponent" ? 1 : 2);
    assert.deepEqual(h.confirmed, [pairedRecord]);
    assert.equal(h.entries.size, 0);
    assert.equal(h.timers.size, 0);
    assert.deepEqual(h.errors, []);
  });
}

/** @param {import("node:test").TestContext} t */
function restorePendingEnd(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const pending = {
    ...pairedRecord,
    matchId: record.inviteId,
    cancelPending: false,
    afterSurrender: true,
  };
  const saved = JSON.stringify({ version: 1, record: pending });
  const h = game({
    initial: response(snapshot(current)),
    records: new Map([[key, saved]]),
  });
  t.after(() => h.pauseEnds());
  const api = h.instance["services"];
  const read = api.readMatchSyncViaApi;
  api.readMatchSyncViaApi = async (...args) => {
    const result = await read(...args);
    result.snapshot.hostMatch = {
      ...required(result.snapshot.hostMatch),
      status: "surrendered",
    };
    return result;
  };
  return { h, pending, api };
}

test("a delayed End Match read preserves the newer disputed score across reload", async (t) => {
  const { h, api, pending } = restorePendingEnd(t);
  t.after(() => h.instance.detachFromMatchSession());
  const read = deferred();
  const older = await api.readMatchSyncViaApi("invite", "invite");
  older.snapshot.hostMatch = match;
  api.readMatchSyncViaApi = async () => {
    await read.promise;
    return older;
  };
  h.wake();
  await settleGame();
  const bootstrap = api.readGameBootstrapViaApi;
  api.readGameBootstrapViaApi = async (...args) => {
    const result = await bootstrap(...args);
    result.match.guestMatch = {
      ...required(result.match.guestMatch),
      fen: canonicalScoreMatchPair().guestMatch.fen,
    };
    return result;
  };
  await h.connect();
  assert.equal(h.instance.isAwaitingMatchResult(), true);
  assert.equal(h.pendingEnd()?.checkpoint?.revision, 3);
  read.resolve();
  await settleGame();
  const reload = game({ records: new Map(h.records) });
  t.after(reload.pauseEnds);
  const restored = required(reload.pendingEnd());
  assert.equal(restored.operationId, pending.operationId);
  assert.equal(restored.checkpoint?.revision, 3);
  assert.deepEqual(restored.checkpoint.recovery, { verifyAfter: 3 });
});

test("late End Match restoration uses the verified board after same-login replacement", async (t) => {
  const { h, api, pending } = restorePendingEnd(t);
  t.after(() => h.instance.detachFromMatchSession());
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  const restore = hideStorage(h);
  const verify = t.mock.method(api, "readMatchSyncViaApi", async () => {
    throw new TypeError("snapshot-unavailable");
  });
  const end = t.mock.method(api, "endRematchViaApi");
  h.instance.connectToGame(pending.loginUid, pending.inviteId, false);
  await settleGame();
  const channel = required(h.events.matches.at(-1)).options;
  channel.onSnapshot({
    ...required(channel.initialSnapshot),
    revision: 4,
    hostMatch: { ...match, status: "surrendered" },
  });
  h.authChange({ uid: "login", generation: "replacement" });
  await settleGame();
  restore();
  h.wake();
  await settleGame();
  assert.equal(verify.mock.callCount(), 0);
  assert.equal(end.mock.callCount(), 1);
  assert.equal(
    end.mock.calls[0]?.arguments[0].operationId,
    pending.operationId,
  );
  assert.equal(h.pendingEnd(), null);
});

test("identical metadata cannot restart verification while a newer revision resumes it once", async (t) => {
  const { h, api, pending } = restorePendingEnd(t);
  t.after(() => h.instance.detachFromMatchSession());
  const read = api.readMatchSyncViaApi;
  api.readMatchSyncViaApi = async (...args) => {
    const result = await read(...args);
    result.snapshot.guestMatch = null;
    return result;
  };
  const verify = t.mock.method(api, "readMatchSyncViaApi");
  await h.connect();
  const channel = required(h.channel());
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(1000);
    await settleGame();
    channel.emit(snapshot(current));
    await settleGame();
  }
  assert.equal(verify.mock.callCount(), 4);
  assert.equal(h.pendingEnd()?.operationId, pending.operationId);
  const next = snapshot({ ...current, revision: 4 });
  h.setResponse(response(next));
  channel.emit(next);
  await settleGame();
  channel.emit(next);
  await settleGame();
  assert.equal(verify.mock.callCount(), 5);
});

test("a newer socket result releases a restored End Match after verification retries run out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const pending = {
    ...record,
    opponentUid: "guest",
    inviteRevision: 1,
    matchId: record.inviteId,
    cancelPending: false,
    afterSurrender: true,
    checkpoint: {
      hostPlayerId: "host",
      guestPlayerId: "guest",
      hostMoves: "",
      guestMoves: "",
      revision: 3,
      recovery: "finish",
    },
  };
  const h = game({
    records: new Map([[key, JSON.stringify({ version: 1, record: pending })]]),
    readMatch: () => ({ ...match, status: "surrendered" }),
  });
  t.after(() => {
    h.pauseEnds();
    h.instance.detachFromMatchSession();
  });
  const restore = hideStorage(h);
  const send = t.mock.method(h.instance["services"], "endRematchViaApi");
  h.instance.connectToGame(record.loginUid, record.inviteId, false);
  await settleGame();
  const live = required(h.instance["live"]);
  const complete = t.mock.method(required(live.commands), "observeCompletion");
  const channel = required(h.events.matches.at(-1)).options;
  const final = required(live.board.verifiedResult);
  assert.ok(final.revision < pending.checkpoint.revision);
  restore();
  h.wake();
  await settleGame();
  for (const delay of [1_000, 2_000, 4_000]) {
    t.mock.timers.tick(delay);
    await settleGame();
  }
  assert.equal(send.mock.callCount(), 0);
  channel.onSnapshot({ ...final, revision: 4 });
  await settleGame();
  assert.equal(complete.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 1);
  assert.equal(
    send.mock.calls[0]?.arguments[0].operationId,
    pending.operationId,
  );
  assert.equal(h.pendingEnd(), null);
});

test("a verified End Match retries the same write without repeating verification", async (t) => {
  const { h, pending, api } = restorePendingEnd(t);
  const verify = t.mock.method(api, "readMatchSyncViaApi");
  const send = api.endRematchViaApi;
  const ids = /** @type {string[]} */ ([]);
  api.endRematchViaApi = async (...args) => {
    ids.push(args[0].operationId);
    if (ids.length <= 4) throw new TypeError("lost reply");
    return send(...args);
  };
  h.wake();
  await settleGame();
  for (const delay of [1_000, 2_000, 4_000, 8_000]) {
    t.mock.timers.tick(delay);
    await settleGame();
  }
  assert.deepEqual(ids, Array(5).fill(pending.operationId));
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(h.pendingEnd(), null);
});

test("a reload after a lost End Match reply keeps the ready request and its operation ID", async (t) => {
  const { h, api, pending } = restorePendingEnd(t);
  const first = t.mock.method(api, "endRematchViaApi", async () => {
    throw new TypeError("lost reply");
  });
  h.wake();
  await settleGame();
  assert.equal(first.mock.callCount(), 1);
  const ready = required(h.pendingEnd());
  assert.equal(ready.operationId, pending.operationId);
  assert.equal(ready.afterSurrender, undefined);
  assert.equal(ready.checkpoint, undefined);
  h.pauseEnds();
  const restored = game({
    records: new Map(h.records),
    initial: response(snapshot(current)),
  });
  t.after(() => restored.pauseEnds());
  const services = restored.instance["services"];
  const read = t.mock.method(services, "readMatchSyncViaApi");
  const send = t.mock.method(services, "endRematchViaApi");
  restored.wake();
  await settleGame();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual(
    send.mock.calls[0]?.arguments[0],
    first.mock.calls[0]?.arguments[0],
  );
  assert.equal(restored.pendingEnd(), null);
});

for (const [method, status, earlyWake] of /** @type {const} */ ([
  ["readMatchSnapshotViaApi", 503, false],
  ["readInviteMetadataViaApi", 409, false],
  ["readMatchSyncViaApi", 409, false],
  ["readMatchSyncViaApi", 503, false],
  ["readMatchSyncViaApi", 503, true],
])) {
  test(`restored End Match bounds HTTP ${status} from ${method} and resumes on ${earlyWake ? "early " : ""}wake`, async (t) => {
    const { h, pending, api } = restorePendingEnd(t);
    const end = t.mock.method(api, "endRematchViaApi");
    const retryAfterMs =
      status === 503 && method === "readMatchSyncViaApi" ? 10_000 : undefined;
    const failed = t.mock.method(api, method, async () => {
      if (method === "readMatchSnapshotViaApi")
        throw new GameplayApiError("unavailable", "match-snapshot-unavailable");
      if (method === "readInviteMetadataViaApi")
        throw new InviteMetadataApiError("http-409", 409);
      throw new MatchSyncApiError(`http-${status}`, status, retryAfterMs);
    });
    h.wake();
    await settleGame();
    await checkRetryDelays(
      t,
      [1_000, 2_000, 4_000].map((delay) => retryAfterMs ?? delay),
      () => failed.mock.callCount(),
      retryAfterMs ? h.wake : undefined,
    );
    if (earlyWake) h.wake();
    t.mock.timers.tick(earlyWake ? required(retryAfterMs) - 1 : 60_000);
    await settleGame();
    assert.equal(failed.mock.callCount(), 4);
    assert.equal(
      h.events.reads.length,
      method === "readMatchSyncViaApi" ? 4 : 0,
    );
    assert.equal(end.mock.callCount(), 0);
    assert.deepEqual(h.pendingEnd(), pending);
    failed.mock.restore();
    if (earlyWake) t.mock.timers.tick(1);
    else h.wake();
    await settleGame();
    assert.equal(end.mock.callCount(), 1);
    assert.equal(
      end.mock.calls[0]?.arguments[0].operationId,
      pending.operationId,
    );
    assert.equal(h.pendingEnd(), null);
  });
}

test("only the queued round can resolve a lost resignation and its cooldown still applies", async () => {
  const h = harness();
  const unverified = { code: "http-429", retryAfterMs: 75_000 };
  const request = { ...pairedRecord, cancelPending: false };
  h.delivery.accept(request, Promise.resolve({ unverified }));
  await settle();
  const { instance } = game();
  const { snapshot: final } = await instance["services"].readMatchSyncViaApi(
    request.inviteId,
    request.matchId,
  );
  const host = required(final.hostMatch);
  const guest = required(final.guestMatch);
  const scope = { ...h.delivery.scope, matchId: request.matchId };
  const journals = instance["journals"];
  const moves = journals.open({ ...scope, playerId: "host" }, host);
  const other = journals.open({ ...scope, playerId: "guest" }, guest);
  final.hostMatch = { ...host, status: "surrendered" };
  h.delivery.observeRound({ ...final, matchId: "invite" }, undefined, moves);
  h.delivery.observeRound(
    { ...final, guestPlayerId: "other" },
    undefined,
    moves,
  );
  h.delivery.observeRound(final, undefined, other);
  assert.equal(h.delivery.needsResult, true);
  h.delivery.observeRound(final, undefined, moves);
  assert.equal(h.delivery.needsResult, false);
  h.delivery.refresh();
  assert.equal(h.calls.length, 0);
  assert.equal(h.fireTimer(), 75_000);
  await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.delivery.pending, null);
});

test("a missing and then verified guest cannot shorten a rate-limit delay", async () => {
  let reads = 0;
  const h = harness({
    submit: async () => {
      if (++reads === 1) return { unverified: null };
      if (reads === 2)
        throw Object.assign(new Error("rate limit"), {
          code: "http-429",
          retryAfterMs: 75_000,
        });
    },
  });
  h.delivery.accept(pairedRecord);
  await settle();
  assert.equal(h.fireTimer(), 1_000);
  await settle();
  h.delivery.reconcilePlayers(incomplete);
  h.delivery.reconcilePlayers(current);
  h.delivery.refresh();
  assert.equal(h.calls.length, 2);
  assert.equal(h.fireTimer(), 75_000);
  await settle();
  assert.deepEqual(h.confirmed, [pairedRecord]);
});

test("rate limiting preserves the intent and waits one minute before retry", async () => {
  const h = harness({
    submit: () =>
      Promise.reject(
        Object.assign(new Error("rate limit"), {
          code: "resource-exhausted",
        }),
      ),
  });
  h.delivery.accept(record);
  await settle();
  assert.equal(required(h.timers.values().next().value).delayMs, 60_000);
  assert.equal(h.entries.has(key), true);
  h.delivery.refresh();
  h.delivery.refresh();
  h.delivery.accept(nextRecord);
  assert.equal(h.calls.length, 1);
  assert.equal(required(h.timers.values().next().value).delayMs, 60_000);
  h.delivery.pause();
});

test("authentication and permanent failures pause without deleting the intent", async () => {
  for (const code of [
    "unauthenticated",
    "permission-denied",
    "not-found",
    "invite-not-found",
    "move-snapshot-unavailable",
    "failed-precondition",
    "invalid-argument",
    "http-401",
    "http-403",
    "http-404",
  ]) {
    let fail = true;
    const h = harness({
      submit: () =>
        fail
          ? Promise.reject(Object.assign(new Error(code), { code }))
          : Promise.resolve(),
    });
    h.delivery.accept(record);
    await settle();
    assert.equal(h.calls.length, 1);
    assert.equal(h.timers.size, 0);
    assert.equal(h.entries.has(key), true);
    fail = false;
    h.delivery.refresh();
    await settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.delivery.pending, null);
  }
});

test("metadata retry-after controls backoff without overflowing timers", async () => {
  for (const [
    code,
    retryAfterMs,
    expectedMs,
  ] of /** @type {[string, number | undefined, number][]} */ ([
    ["http-429", undefined, 60_000],
    ["http-429", 120_000, 120_000],
    ["http-429", 0, 60_000],
    ["http-429", -1, 60_000],
    ["http-429", Infinity, 60_000],
    ["http-429", NaN, 60_000],
    ["http-429", Number.MAX_SAFE_INTEGER, 2_147_483_647],
    ["http-503", 90_000, 90_000],
  ])) {
    const h = harness({
      submit: () =>
        Promise.reject(
          Object.assign(new Error(code), {
            code,
            retryAfterMs,
          }),
        ),
    });
    h.delivery.accept(record);
    await settle();
    assert.equal(required(h.timers.values().next().value).delayMs, expectedMs);
    assert.equal(h.entries.has(key), true);
    h.delivery.refresh();
    assert.equal(h.calls.length, 1);
    h.delivery.pause();
  }
});

test("account changes pause delivery and an old response cannot confirm another account", async () => {
  const pending = deferred();
  const h = harness({ submit: () => pending.promise });
  h.delivery.accept(record);
  h.setAuthorized(false);
  h.delivery.pause();
  required(pending.resolve)();
  await settle();
  assert.deepEqual(h.delivery.pending, record);
  assert.equal(h.confirmed.length, 0);
  h.delivery.refresh();
  assert.equal(h.calls.length, 1);
  h.setAuthorized(true);
  h.delivery.refresh();
  await settle();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.confirmed, [record]);
});

test("offline retries sleep until a wake event", async () => {
  const h = harness({ submit: () => Promise.reject(new Error("network")) });
  h.delivery.accept(record);
  await settle();
  h.setOnline(false);
  h.fireTimer();
  assert.equal(h.calls.length, 1);
  assert.equal(h.timers.size, 0);
  h.setOnline(true);
  h.delivery.refresh();
  await settle();
  assert.equal(h.calls.length, 2);
  h.delivery.pause();
});

test("authoritative metadata confirmation cancels retries", async () => {
  const h = harness({ submit: () => Promise.reject(new Error("network")) });
  h.delivery.accept(record);
  await settle();
  assert.equal(h.timers.size, 1);
  h.delivery.confirm();
  assert.equal(h.timers.size, 0);
  assert.equal(h.delivery.pending, null);
  assert.equal(h.entries.has(key), false);
  h.delivery.refresh();
  assert.equal(h.calls.length, 1);
});

test("late completion cannot clear a newer intent", async () => {
  const first = deferred();
  const second = deferred();
  const h = harness({
    submit: (value) =>
      value.operationId === record.operationId ? first.promise : second.promise,
  });
  h.delivery.accept(record);
  h.delivery.confirm();
  h.delivery.accept(nextRecord);
  assert.equal(h.calls.length, 1);
  required(first.resolve)();
  await settle();
  assert.deepEqual(h.delivery.pending, nextRecord);
  assert.equal(
    JSON.parse(required(h.entries.get(key))).record.operationId,
    nextRecord.operationId,
  );
  assert.equal(h.calls.length, 2);
  required(second.resolve)();
  await settle();
  assert.deepEqual(h.confirmed, [record, nextRecord]);
});

const pendingProposal = snapshot({
  hostRematches: { state: "open", indices: [1] },
});

test("classifying a legacy cancellation cannot overwrite a newer saved end", () => {
  const h = harness({ online: false });
  h.delivery.accept(record);
  const newer = JSON.stringify({ version: 1, record: nextRecord });
  h.entries.set(key, newer);
  h.delivery.observeInvite(pendingProposal, "update");
  assert.equal(h.delivery.pending?.cancelPending, true);
  assert.equal(h.entries.get(key), newer);
  h.delivery.confirm();
  assert.equal(h.entries.get(key), newer);
});

test("a failed cancellation upgrade keeps the intent in memory and removes the ambiguous saved end", async () => {
  const entries = new Map([[key, JSON.stringify({ version: 1, record })]]);
  const quota = new DOMException("storage full", "QuotaExceededError");
  const h = harness({
    storage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: () => {
        throw quota;
      },
      removeItem: (key) => entries.delete(key),
    },
  });
  h.delivery.observeInvite(pendingProposal, "update");
  assert.deepEqual(h.errors, [quota]);
  assert.equal(harness({ entries }).delivery.pending, null);
  h.delivery.refresh();
  await settle();
  assert.deepEqual(h.calls, [{ ...record, cancelPending: true }]);
});

for (const superseded of [false, true]) {
  test(`an offline end retries its first failed save on wake ${superseded ? "without replacing a newer request" : "before a reload"}`, () => {
    const entries = new Map();
    let full = true;
    const h = harness({
      online: false,
      storage: {
        getItem: (key) => entries.get(key) ?? null,
        setItem: (key, value) => {
          if (full) throw new Error("quota exceeded");
          entries.set(key, value);
        },
        removeItem: (key) => entries.delete(key),
      },
    });
    h.delivery.accept(pairedRecord);
    assert.equal(h.errors.length, 1);
    assert.equal(entries.size, 0);
    full = false;
    if (superseded)
      entries.set(key, JSON.stringify({ version: 1, record: nextRecord }));
    h.delivery.refresh();
    const reloaded = harness({ entries, online: false });
    assert.deepEqual(
      reloaded.delivery.pending,
      superseded ? nextRecord : pairedRecord,
    );
    assert.equal(h.calls.length, 0);
  });
}

test("unavailable persistence keeps the end in memory through retries", async () => {
  for (const storage of [
    null,
    {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota exceeded");
      },
      removeItem: () => undefined,
    },
  ]) {
    const pending = deferred();
    let attempts = 0;
    const h = harness({
      storage,
      submit: () =>
        attempts++ === 0
          ? Promise.reject(new Error("network"))
          : pending.promise,
    });
    assert.equal(h.delivery.accept(record), true);
    assert.deepEqual(h.delivery.pending, record);
    assert.deepEqual(h.calls, [record]);
    assert.equal(h.errors.length, 1);
    await settle();
    assert.equal(h.timers.size, 1);
    h.fireTimer();
    assert.deepEqual(h.calls, [record, record]);
    assert.deepEqual(h.delivery.pending, record);
    required(pending.resolve)();
    await settle();
    assert.equal(h.delivery.pending, null);
    assert.deepEqual(h.confirmed, [record]);
    assert.equal(h.timers.size, 0);
  }
});

test("invalid or mismatched stored records never submit", () => {
  const checkpoint = {
    hostPlayerId: record.actorUid,
    guestPlayerId: "guest",
    revision: 7,
    hostMoves: "a-z",
    guestMoves: "",
    recovery: null,
  };
  for (const value of [
    ...[
      { checkpoint },
      { afterSurrender: true, queuedThrough: "a" },
      { afterSurrender: true, checkpoint, queuedThrough: "a" },
      { afterSurrender: true, checkpoint, queuedThrough: "a-b-c" },
      { afterSurrender: true, checkpoint, queuedThrough: 3 },
      { afterSurrender: true, checkpoint: { ...checkpoint, revision: -1 } },
      {
        afterSurrender: true,
        checkpoint: { ...checkpoint, guestPlayerId: "other" },
      },
    ].map((fields) =>
      JSON.stringify({
        version: 1,
        record: { ...pairedRecord, cancelPending: false, ...fields },
      }),
    ),
    "malformed JSON",
    JSON.stringify({ version: 2, record }),
    JSON.stringify({
      version: 1,
      record: { ...record, operationId: "invalid" },
    }),
    JSON.stringify({ version: 1, record: { ...record, loginUid: "other" } }),
    JSON.stringify({ version: 1, record: { ...record, matchId: "other1" } }),
    JSON.stringify({ version: 1, record: { ...record, actorUid: "../other" } }),
    JSON.stringify({
      version: 1,
      record: { ...record, opponentUid: "other ", inviteRevision: 1 },
    }),
    JSON.stringify({
      version: 1,
      record: { ...record, opponentUid: record.actorUid, inviteRevision: 1 },
    }),
    JSON.stringify({
      version: 1,
      record: { ...record, opponentUid: "other", inviteRevision: -1 },
    }),
    JSON.stringify({
      version: 1,
      record: { ...record, cancelPending: "true" },
    }),
    JSON.stringify({
      version: 1,
      record: { ...record, matchId: record.inviteId, cancelPending: true },
    }),
  ]) {
    const h = harness({ entries: new Map([[key, value]]) });
    h.delivery.refresh();
    assert.equal(h.delivery.pending, null);
    assert.equal(h.calls.length, 0);
    assert.equal(h.errors.length, 1);
  }
});

test("new intent rejects invalid scope and cannot be accepted by another account", () => {
  const h = harness({ online: false });
  assert.equal(h.delivery.accept({ ...record, inviteId: "other" }), false);
  assert.equal(h.delivery.accept({ ...record, loginUid: "other" }), false);
  assert.equal(h.delivery.accept({ ...record, matchId: "other1" }), false);
  h.setAuthorized(false);
  assert.equal(h.delivery.accept(record), false);
  assert.equal(h.delivery.pending, null);
  assert.equal(h.entries.size, 0);
});

test("confirmation leaves incomplete stored envelopes untouched", () => {
  for (const operationId of [record.operationId, nextRecord.operationId]) {
    const h = harness({ online: false });
    assert.equal(h.delivery.accept(record), true);
    const stored = JSON.stringify({ record: { operationId } });
    h.entries.set(key, stored);
    h.delivery.confirm();
    assert.equal(h.delivery.pending, null);
    assert.deepEqual(h.confirmed, [record]);
    assert.deepEqual(h.errors, []);
    assert.equal(h.entries.get(key), stored);
  }
});

for (const replacement of ["absent", "saved externally", "accepted locally"]) {
  test(`delayed storage cleanup preserves a newer end (${replacement})`, async () => {
    const entries = new Map();
    let available = true;
    const h = harness({
      online: false,
      storage: {
        getItem(key) {
          if (!available) throw new Error("storage-unavailable");
          return entries.get(key) ?? null;
        },
        setItem(key, value) {
          if (!available) throw new Error("storage-unavailable");
          entries.set(key, value);
        },
        removeItem: (key) => entries.delete(key),
      },
    });
    assert.equal(h.delivery.accept(record), true);
    available = false;
    h.delivery.confirm();
    if (replacement === "accepted locally") {
      assert.equal(h.delivery.accept(nextRecord), true);
      h.delivery.confirm();
    }
    assert.equal(h.delivery.clearSettledStorage(), record.operationId);
    available = true;
    const next = JSON.stringify({ version: 1, record: nextRecord });
    if (replacement === "saved externally") entries.set(key, next);
    assert.equal(h.delivery.clearSettledStorage(), null);
    assert.equal(
      entries.get(key),
      replacement === "saved externally" ? next : undefined,
    );
    assert.equal(h.delivery.pending, null);
    assert.equal(h.calls.length, 0);
  });
}

for (const [failure, recovery] of [
  ["getItem", "before navigation"],
  ["getItem", "after navigation"],
  ["removeItem", "after reload"],
  ["sessionStorage", "before wake"],
  ["sessionStorage", "after navigation"],
  ["sessionStorage", "after reload"],
]) {
  test(`a rejected move keeps its canceled End Match from resubmitting when ${failure} recovers ${recovery}`, async (t) => {
    const move = deferred();
    const h = game({
      submitMove: async () => {
        await move.promise;
        return assert.fail("expected rejection");
      },
    });
    const send = t.mock.method(h.instance["services"], "endRematchViaApi");
    await h.connect();
    const input = "l10,5;l9,4";
    h.instance.sendMove(input, whiteOpening([input]).fen, "invite");
    assert.equal(h.instance.sendEndMatchIndicator(), true);
    await settleGame();
    const pending = required(h.pendingEnd());
    const endKey = rematchEndDeliveryStorageKey(pending);
    const storage = h.instance["services"].window.sessionStorage;
    const restore = failure === "sessionStorage" ? hideStorage(h) : undefined;
    const { getItem, removeItem } = storage;
    let unavailable = true;
    const guard = (/** @type {string} */ key) => {
      if (key === endKey && unavailable) throw new Error("storage-unavailable");
    };
    t.after(() => {
      unavailable = false;
      h.instance.detachFromMatchSession();
    });
    if (failure === "getItem")
      storage.getItem = (key) => {
        guard(key);
        return getItem(key);
      };
    if (!restore)
      storage.removeItem = (key) => {
        guard(key);
        removeItem(key);
      };
    move.reject(
      Object.assign(new Error("match-move-illegal"), {
        code: "failed-precondition",
      }),
    );
    await settleGame();
    assert.equal(send.mock.callCount(), 0);
    assert.equal(h.instance.canSendMove("invite"), true);
    if (recovery === "before navigation") unavailable = false;
    if (recovery !== "before wake") h.instance.detachFromMatchSession();
    await settleGame();
    if (recovery === "after reload") {
      const reload = game({ records: new Map(h.records) });
      assert.equal(reload.pendingEnd(), null);
      reload.wake();
      await settleGame();
      assert.equal(reload.records.has(endKey), false);
      assert.equal(reload.events.reads.length, 0);
    }
    unavailable = false;
    restore?.();
    h.wake();
    await settleGame();
    assert.equal(send.mock.callCount(), 0);
    if (restore) {
      const reload = game({ records: new Map(h.records) });
      t.after(reload.pauseEnds);
      const replay = t.mock.method(
        reload.instance["services"],
        "endRematchViaApi",
      );
      reload.wake();
      await settleGame();
      assert.equal(replay.mock.callCount(), 0);
    }
    assert.equal(h.records.has(endKey), false);
    if (recovery === "before wake") {
      h.instance.detachFromMatchSession();
      await settleGame();
    }
    assert.equal(h.instance["rematchEndDeliveries"].size, 0);
  });
}
