import assert from "node:assert/strict";
import test from "node:test";
import { createAutomatchMutations } from "../src/automatchD1/mutations.ts";
import { decodeSnapshot, encodeValue } from "../src/automatchD1/codec.ts";
import type { AutomatchRoot } from "../src/automatchD1/types.ts";
import type { GameSessionChange } from "../src/gameSessionContracts.ts";
import {
  digest,
  encodeSessionChanges,
  planSessionWrite,
} from "../src/gameSessionCodec.ts";
import { inviteDocumentFixture } from "./inviteDocumentFixture.ts";
import { publicMatchFixture } from "./matchRecordFixture.ts";
import { buildAutomatchReceiptChanges } from "../src/automatch/receipts.ts";
import { requestAutomatchProfileProjection } from "../src/gameSessionProjectionChanges.ts";
import {
  buildPendingAutomatchTelegramSource,
  buildAutomatchTelegramProjectionChanges,
} from "../../../runtime/telegram/automatchSource.js";
import {
  SESSION_TIMESTAMP,
  sessionIncrement,
} from "../src/sessionValueOperations.ts";
import { canonicalAutomatchFixture } from "./automatchRecordFixture.ts";

function preparation(records: ReadonlyMap<string, unknown> = new Map()) {
  const read = async <Root extends AutomatchRoot>(root: Root, key: string) => {
    const value = records.get(`${root}/${key}`) ?? null;
    return decodeSnapshot(root, {
      record_key: key,
      payload_json: value === null ? null : JSON.stringify(value),
      revision: value === null ? 0 : 1,
    });
  };
  return createAutomatchMutations(
    {} as D1Database,
    {},
    {
      read,
      readMutationRecords: (requests) =>
        Promise.all(requests.map(({ root, key }) => read(root, key))),
    },
  );
}

function preCleanupResolution(
  value: unknown,
  current: unknown,
  nowMs: number,
): unknown {
  if (Array.isArray(value))
    return value.map((entry, index) =>
      preCleanupResolution(
        entry,
        Array.isArray(current) ? current[index] : null,
        nowMs,
      ),
    );
  if (value === null || typeof value !== "object") return value;
  const row = value as Record<string, unknown>;
  if (row[".sv"] === "timestamp") return nowMs;
  if (row[".sv"] !== undefined) {
    const marker = row[".sv"] as { increment: number };
    return (
      (typeof current === "number" && Number.isFinite(current) ? current : 0) +
      marker.increment
    );
  }
  const baseline =
    current !== null && typeof current === "object"
      ? (current as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    Object.entries(row).map(([key, child]) => [
      key,
      preCleanupResolution(
        child,
        Object.hasOwn(baseline, key) ? baseline[key] : null,
        nowMs,
      ),
    ]),
  );
}

test("typed mutation preparation preserves pre-cleanup stored bytes and operation digests", async () => {
  const nowMs = 1_800_000_000_000;
  const oldTimestamp = { ".sv": "timestamp" };
  const entry = canonicalAutomatchFixture("automatch", { uid: "host" });
  assert.ok(entry);
  const receipt = buildAutomatchReceiptChanges(
    "host",
    { operationId: "operation", emojiId: 1, aura: "none" },
    {
      ok: true,
      inviteId: "invite",
      mode: "pending",
      matchedImmediately: false,
    },
    "projection",
    true,
  )[0]!;
  assert.equal(receipt.kind, "mutation-receipt");
  if (receipt.kind !== "mutation-receipt") throw new Error("receipt-required");
  const source = buildPendingAutomatchTelegramSource({
    inviteId: "invite",
    timestamp: SESSION_TIMESTAMP,
    waitingText: "Waiting",
    canceledText: "Canceled",
  });
  const profile = requestAutomatchProfileProjection({
    inviteId: "invite",
    requestId: "projection",
    timestamp: SESSION_TIMESTAMP,
  })[0]!;
  assert.equal(profile.kind, "profile-outbox");
  if (profile.kind !== "profile-outbox" || profile.value === null)
    throw new Error("profile-outbox-required");
  const telegram = buildAutomatchTelegramProjectionChanges({
    inviteId: "invite",
    requestId: "projection",
    timestamp: SESSION_TIMESTAMP,
  })[0]!;
  assert.equal(telegram.kind, "telegram-outbox");
  if (telegram.kind !== "telegram-outbox" || telegram.value === null)
    throw new Error("telegram-outbox-required");
  const changes: GameSessionChange[] = [
    {
      kind: "automatch-entry",
      inviteId: "invite",
      value: { ...entry, timestamp: SESSION_TIMESTAMP },
    },
    { kind: "telegram-source", inviteId: "invite", value: source },
    telegram,
    profile,
    receipt,
  ];
  const oldValues = new Map<string, unknown>([
    ["automatch", { ...entry, timestamp: oldTimestamp }],
    [
      "telegramAutomatches",
      { ...source, createdAtMs: oldTimestamp, updatedAtMs: oldTimestamp },
    ],
    [
      "telegramProjectionOutbox/automatch",
      { ...telegram.value, updatedAtMs: oldTimestamp },
    ],
    [
      "profileGameProjectionOutbox/automatch",
      {
        ...profile.value,
        sourceUpdatedAtMs: oldTimestamp,
        lastQueuedAtMs: oldTimestamp,
      },
    ],
    [
      "gameplayMutationReceipts",
      { ...receipt.value, completedAtMs: oldTimestamp },
    ],
    [
      "gameplayMutationReceiptExpirations",
      { ...receipt.expiration, completedAtMs: oldTimestamp },
    ],
  ]);
  const plan = planSessionWrite(changes);
  const prepared = await preparation().prepareChanges(plan.records, nowMs);
  assert.equal(prepared.length, oldValues.size);
  const expected = prepared.map(({ current }) => ({
    current,
    value: preCleanupResolution(oldValues.get(current.root), null, nowMs),
  }));
  for (const [index, mutation] of prepared.entries())
    assert.equal(
      encodeValue(mutation.value),
      encodeValue(expected[index]!.value),
    );
  const identity = {
    transitionId: "transition",
    inviteId: "invite",
    createdAtMs: nowMs,
  };
  assert.equal(
    await digest({ ...identity, mutations: prepared }),
    await digest({ ...identity, mutations: expected }),
  );
  assert.equal(JSON.stringify(prepared).includes('".sv"'), false);
  assert.equal(JSON.stringify(prepared).includes('"kind":"timestamp"'), false);
  receipt.value.response.inviteId = "changed-after-preparation";
  assert.deepEqual(
    await preparation().prepareChanges(plan.records, nowMs),
    prepared,
  );
  assert.equal(
    encodeValue(prepared[4]!.value),
    encodeValue(expected[4]!.value),
  );
});

test("repeated counter operations retain snapshot baselines and retry preparation is identical", async () => {
  const source = canonicalAutomatchFixture("telegramAutomatches", {
    generation: 5,
  });
  const records = new Map([["telegramAutomatches/invite", source]]);
  const changes: GameSessionChange[] = [2, 4].map((delta) => ({
    kind: "telegram-source-merge",
    inviteId: "invite",
    value: {
      generation: sessionIncrement(delta),
      updatedAtMs: SESSION_TIMESTAMP,
    },
  }));
  const store = preparation(records);
  const plan = planSessionWrite(changes);
  const first = await store.prepareChanges(plan.records, 123);
  const replay = await store.prepareChanges(plan.records, 123);
  assert.deepEqual(replay, first);
  assert.ok(source);
  const expected = { ...source, generation: 9, updatedAtMs: 123 };
  assert.equal(encodeValue(first[0]!.value), encodeValue(expected));
  assert.equal(await digest(first), await digest(replay));
  assert.deepEqual(source.generation, 5);
  records.set("telegramAutomatches/invite", { ...source, generation: 10 });
  const retry = await store.prepareChanges(plan.records, 123);
  assert.deepEqual(retry[0]?.value, { ...expected, generation: 14 });
});

test("invite writes preserve input order and the last value for each replay field", () => {
  const inviteId = "invite";
  const series = { state: "open" as const, indices: [1] };
  const changes: GameSessionChange[] = [
    { kind: "invite-fields", inviteId, value: { guestId: "first" } },
    { kind: "invite-operation", inviteId, loginUid: "host", operationId: "op" },
    { kind: "invite-rematches", inviteId, role: "guest", value: series },
    { kind: "invite-fields", inviteId, value: { guestId: "second" } },
    { kind: "automatch-entry", inviteId, value: null },
  ];
  const plan = planSessionWrite(changes);
  assert.equal(plan.kind, "transition");
  assert.deepEqual(plan.inviteChanges, [
    { inviteId, value: { guestId: "first" } },
    { inviteId, value: {}, operationIds: { host: "op" } },
    { inviteId, value: { guestRematches: series } },
    { inviteId, value: { guestId: "second" } },
  ]);
  assert.deepEqual(plan.inviteUpdates, {
    guestId: "second",
    "automatchOperationIds/host": "op",
    guestRematches: series,
  });
  assert.deepEqual(encodeSessionChanges(changes), {
    "invites/invite/guestId": "second",
    "invites/invite/automatchOperationIds/host": "op",
    "invites/invite/guestRematches": series,
    "automatch/invite": null,
  });
});

test("a seat creation takes its invite from the receipt and still guards the unchanged invite", () => {
  const receipts = buildAutomatchReceiptChanges(
    "host",
    { operationId: "op", emojiId: 1, aura: "none" },
    {
      ok: true,
      inviteId: "invite",
      mode: "pending",
      matchedImmediately: false,
    },
    null,
    false,
  );
  const direct = planSessionWrite(receipts);
  assert.equal(direct.kind, "direct");
  assert.deepEqual(direct.resources, ["gameplay-operation:op"]);
  const seat = {
    kind: "match-create" as const,
    playerId: "host",
    matchId: "invite1",
    value: publicMatchFixture({ fen: "seed" }),
  };
  const plan = planSessionWrite([seat, ...receipts]);
  assert.equal(plan.kind, "transition");
  assert.equal(plan.inviteId, "invite");
  assert.deepEqual(plan.inviteChanges, [{ inviteId: "invite", value: {} }]);
  assert.deepEqual(plan.matchUpdates, [
    { path: "players/host/matches/invite1", value: seat.value },
  ]);
  assert.throws(
    () => planSessionWrite([{ ...seat, matchId: "invite01" }, ...receipts]),
    /match-outside-invite/,
  );
});

test("a parent and child path conflict in either order", () => {
  const inviteId = "invite";
  const parent: GameSessionChange = {
    kind: "invite-merge",
    inviteId,
    value: inviteDocumentFixture({}),
  };
  const child: GameSessionChange = {
    kind: "invite-fields",
    inviteId,
    value: { guestId: "guest" },
  };
  const entry: GameSessionChange = {
    kind: "automatch-entry",
    inviteId,
    value: null,
  };
  for (const pair of [
    [parent, child],
    [child, parent],
  ]) {
    assert.throws(
      () => planSessionWrite([entry, ...pair]),
      /overlapping-updates/,
    );
  }
});

test("canonical writes reject retired markers and never evaluate operations in unrelated fields", async () => {
  const entry = canonicalAutomatchFixture("automatch", {});
  assert.ok(entry);
  const store = preparation();
  for (const value of [
    { ...entry, timestamp: { ".sv": "timestamp" } },
    { ...entry, timestamp: SESSION_TIMESTAMP, username: { kind: "timestamp" } },
  ])
    await assert.rejects(async () =>
      store.prepareChanges(
        Reflect.apply(planSessionWrite, undefined, [
          [{ kind: "automatch-entry", inviteId: "invite", value }],
        ]).records,
        123,
      ),
    );
});
