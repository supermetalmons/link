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
import {
  RematchEndDelivery,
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
        ? [{ inviteId: record.inviteId, operationId: record.operationId }]
        : [],
    );
  });
}

for (const reload of [false, true]) {
  test(`proposal cancellation checks only metadata ${reload ? "after reload" : "on click"}`, async (t) => {
    const receipt = deferred();
    const pending = { ...pairedRecord, cancelPending: true };
    const h = game({
      initial: response(
        snapshot({
          revision: 3,
          hostRematches: { state: "open", indices: [1] },
        }),
      ),
      records: reload
        ? new Map([[key, JSON.stringify({ version: 1, record: pending })]])
        : new Map(),
    });
    t.after(() => {
      receipt.resolve();
      h.pauseEnds();
      h.instance.detachFromMatchSession();
    });
    if (!reload) await h.connect();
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
    if (reload) h.wake();
    else assert.equal(h.instance.sendEndMatchIndicator(true), true);
    const operationId = reload
      ? record.operationId
      : required(h.pendingEnd()).operationId;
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
      ...(cancelPending && { pendingMatchId: record.matchId }),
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

test("classifying a legacy cancellation cannot overwrite a newer saved end", () => {
  const h = harness({ online: false });
  h.delivery.accept(record);
  const newer = JSON.stringify({ version: 1, record: nextRecord });
  h.entries.set(key, newer);
  h.delivery.rememberCancellation(record.operationId);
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
  h.delivery.rememberCancellation(record.operationId);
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
    assert.equal(h.delivery.clearSettledStorage(), false);
    available = true;
    const next = JSON.stringify({ version: 1, record: nextRecord });
    if (replacement === "saved externally") entries.set(key, next);
    assert.equal(h.delivery.clearSettledStorage(), true);
    assert.equal(
      entries.get(key),
      replacement === "saved externally" ? next : undefined,
    );
    assert.equal(h.delivery.pending, null);
    assert.equal(h.calls.length, 0);
  });
}

for (const recovery of [
  "before navigation",
  "after navigation",
  "after reload",
]) {
  test(`a rejected move keeps its canceled End Match from resubmitting when storage recovers ${recovery}`, async (t) => {
    const move = deferred();
    let ends = 0;
    const h = game({
      submitMove: async () => {
        await move.promise;
        return assert.fail("expected rejection");
      },
      end: async ({ inviteId }) => {
        ends++;
        return {
          ok: true,
          actorUid: "host",
          inviteId,
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    await h.connect();
    const input = "l10,5;l9,4";
    h.instance.sendMove(input, whiteOpening([input]).fen, "invite");
    assert.equal(h.instance.sendEndMatchIndicator(), true);
    await settleGame();
    const pending = required(h.pendingEnd());
    const endKey = rematchEndDeliveryStorageKey(pending);
    const storage = h.instance["services"].window.sessionStorage;
    const { getItem, removeItem } = storage;
    let unavailable = true;
    const guard = (/** @type {string} */ key) => {
      if (key === endKey && unavailable) throw new Error("storage-unavailable");
    };
    t.after(() => {
      unavailable = false;
      h.instance.detachFromMatchSession();
    });
    if (recovery !== "after reload")
      storage.getItem = (key) => {
        guard(key);
        return getItem(key);
      };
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
    assert.equal(ends, 0);
    assert.equal(h.instance.canSendMove("invite"), true);
    if (recovery === "before navigation") unavailable = false;
    h.instance.detachFromMatchSession();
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
    h.wake();
    await settleGame();
    assert.equal(ends, 0);
    assert.equal(h.records.has(endKey), false);
    assert.equal(h.instance["rematchEndDeliveries"].size, 0);
  });
}
