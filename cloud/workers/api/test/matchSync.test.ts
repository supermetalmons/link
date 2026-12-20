import { inviteDocumentFixture } from "./inviteDocumentFixture.ts";
import { publicMatchFixture } from "./matchRecordFixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyMatchSyncDelta,
  isMatchSyncUpdate,
  isMatchSyncMessage,
  isMatchSyncSnapshot,
  isReadMatchSyncResponse,
  MATCH_SYNC_MAX_MESSAGE_BYTES,
} from "../../../runtime/shared/match-sync.js";
import {
  createMatchSyncDelta,
  createMatchSyncSnapshot,
  encodeMatchSyncSnapshot,
  isRegisteredSyncMatch,
  type MatchSyncMetadata,
} from "../src/matchSync.ts";
import { normalizeInviteMetadata } from "../src/inviteMetadata.ts";
import { MAX_RECORD_KEY_BYTES } from "../src/recordKeys.ts";

function metadata(
  value: Record<string, unknown> = {},
  inviteId = "invite-10",
): MatchSyncMetadata {
  const result = normalizeInviteMetadata(
    inviteId,
    inviteDocumentFixture({
      hostId: "host-login",
      guestId: "guest-login",
      hostColor: "white",
      ...value,
    }),
  );
  if (result.status !== "ok") throw new Error("invalid-fixture");
  return result;
}

const match = publicMatchFixture({
  version: 2,
  color: "white",
  emojiId: 1,
  aura: "none" as const,
  gameVariant: "standard",
  fen: "initial",
  status: "",
  flatMovesString: "",
  timer: "",
});

test("match sync includes only normalized public fields and permits pending creation", () => {
  const snapshot = createMatchSyncSnapshot(
    metadata(),
    "invite-10",
    {
      ...match,
      sessionCreation: "private-receipt",
      reaction: null,
    },
    null,
  );
  assert.deepEqual(snapshot.hostMatch, match);
  assert.equal(snapshot.guestMatch, null);
  assert.equal(isMatchSyncSnapshot(snapshot), true);
  assert.equal(isReadMatchSyncResponse({ ok: true, snapshot }), true);
  assert.equal(
    isMatchSyncMessage({ schemaVersion: 1, type: "snapshot", snapshot }),
    true,
  );
  assert.equal(
    isMatchSyncSnapshot(
      createMatchSyncSnapshot(
        metadata({ guestId: null }),
        "invite-10",
        null,
        null,
      ),
    ),
    true,
  );
  assert.equal(
    isMatchSyncSnapshot({
      ...snapshot,
      guestPlayerId: null,
      guestMatch: match,
    }),
    false,
  );
});

test("match sync rejects foreign targets, records, extra fields and invalid revisions", () => {
  const snapshot = createMatchSyncSnapshot(
    metadata(),
    "invite-10",
    match,
    null,
  );
  for (const invalid of [
    { ...snapshot, matchId: "elsewhere" },
    { ...snapshot, matchId: "invite-1001" },
    { ...snapshot, hostPlayerId: "bad/path" },
    { ...snapshot, guestPlayerId: snapshot.hostPlayerId },
    { ...snapshot, revision: -1 },
    { ...snapshot, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...snapshot, privateField: true },
    { ...snapshot, hostMatch: { ...match, privateField: true } },
  ])
    assert.equal(isMatchSyncSnapshot(invalid), false);
  assert.equal(
    isMatchSyncMessage({ schemaVersion: 2, type: "snapshot", snapshot }),
    false,
  );
  assert.equal(
    isReadMatchSyncResponse({ ok: true, snapshot, viewer: {} }),
    false,
  );
});

test("registered pending rematches are readable without accepting arbitrary suffixes", () => {
  for (const rematches of [
    { hostRematches: "1;2", guestRematches: "1" },
    { hostRematches: "1", guestRematches: "1;2" },
    { hostRematches: "1;2x", guestRematches: "1" },
    { hostRematches: "1x", guestRematches: "1;2" },
  ]) {
    const source = metadata(rematches);
    assert.equal(isRegisteredSyncMatch(source, "invite-10"), true);
    assert.equal(isRegisteredSyncMatch(source, "invite-101"), true);
    assert.equal(isRegisteredSyncMatch(source, "invite-102"), true);
    assert.equal(isRegisteredSyncMatch(source, "invite-103"), false);
    assert.equal(isRegisteredSyncMatch(source, "invite-1001"), false);
  }
});

test("sync registration retains canonical and bounded record-key checks", () => {
  const source = metadata({ hostRematches: "1" });
  for (const matchId of [
    " invite-101",
    "invite-101 ",
    "invite-10/1",
    "invite-101#",
    "invite-101\u0000",
  ]) {
    assert.equal(isRegisteredSyncMatch(source, matchId), false, matchId);
  }
  const inviteId = "a".repeat(MAX_RECORD_KEY_BYTES);
  const bounded = metadata({ hostRematches: "1" }, inviteId);
  assert.equal(isRegisteredSyncMatch(bounded, inviteId), true);
  assert.equal(isRegisteredSyncMatch(bounded, `${inviteId}1`), false);
});

test("invalid upstream records are errors rather than missing records", () => {
  for (const value of [
    undefined,
    {},
    { ...match, fen: "" },
    { ...match, timer: 12 },
    { ...match, fen: "x".repeat(16 * 1024 + 1) },
  ]) {
    assert.throws(
      () => createMatchSyncSnapshot(metadata(), "invite-10", value, null),
      /source-invalid/,
    );
  }
});

test("pair envelope supports the largest escaped records allowed by the existing field limits", () => {
  const escaped = {
    ...match,
    fen: "\u0001".repeat(16 * 1024),
    flatMovesString: "\u0001".repeat(64 * 1024),
    gameVariant: "\u0001".repeat(256),
  };
  const snapshot = createMatchSyncSnapshot(metadata(), "invite-10", escaped, {
    ...escaped,
    color: "black",
  });
  const message = JSON.stringify({
    schemaVersion: 1,
    type: "snapshot",
    snapshot,
  });
  assert.equal(isMatchSyncMessage(JSON.parse(message)), true);
  assert.equal(encodeMatchSyncSnapshot(snapshot).message, message);
  assert.ok(
    new TextEncoder().encode(message).byteLength <=
      MATCH_SYNC_MAX_MESSAGE_BYTES,
  );
});

test("a published revision can append both histories without resending the pair", () => {
  const first = createMatchSyncSnapshot(
    metadata(),
    "invite-10",
    { ...match, flatMovesString: "x-y" },
    { ...match, color: "black" },
  );
  const second = {
    ...first,
    revision: 1,
    hostMatch: { ...first.hostMatch!, flatMovesString: "x-y-z", fen: "host" },
    guestMatch: { ...first.guestMatch!, flatMovesString: "a-b", fen: "guest" },
  };
  const delta = createMatchSyncDelta(first, second);
  assert.ok(delta);
  assert.equal(isMatchSyncUpdate(delta), true);
  assert.deepEqual(delta.host, {
    playerId: "host-login",
    from: 3,
    append: "z",
    fen: "host",
  });
  assert.deepEqual(delta.guest, {
    playerId: "guest-login",
    from: 0,
    append: "a-b",
    fen: "guest",
  });
  assert.ok(
    JSON.stringify(delta).length < encodeMatchSyncSnapshot(second).bytes,
  );
  assert.deepEqual(applyMatchSyncDelta(first, delta), second);
  assert.equal(first.hostMatch!.flatMovesString, "x-y");
  assert.equal(first.guestMatch!.flatMovesString, "");
  for (const wrong of [
    { ...first, revision: 1 },
    { ...first, guestPlayerId: "other" },
    { ...first, hostMatch: null },
    { ...first, hostMatch: match },
    { ...first, matchId: "invite-101" },
  ])
    assert.equal(applyMatchSyncDelta(wrong, delta), null);
});

test("owner, record, timer, status and non-append changes require full snapshots", () => {
  const first = createMatchSyncSnapshot(
    metadata(),
    "invite-10",
    { ...match, flatMovesString: "x-y" },
    null,
  );
  const hostMatch = { ...match, flatMovesString: "x-y-z", fen: "later" };
  const second = { ...first, hostMatch, revision: 1 };
  for (const wrong of [
    { ...second, inviteId: "other" },
    { ...second, revision: 2 },
    { ...second, hostPlayerId: "other" },
    { ...second, guestMatch: match },
    { ...second, hostMatch: null },
    { ...second, hostMatch: { ...hostMatch, version: 1 } },
    { ...second, hostMatch: { ...hostMatch, gameVariant: "other" } },
    {
      ...second,
      hostMatch: { ...hostMatch, timer: { state: "finished" as const } },
    },
    { ...second, hostMatch: { ...hostMatch, status: "surrendered" as const } },
    ...["x-y", "x", "x-ya", "x-y--z", "x-y-z-", "x-y-a--b"].map(
      (flatMovesString) => ({
        ...second,
        hostMatch: { ...hostMatch, flatMovesString },
      }),
    ),
  ])
    assert.equal(createMatchSyncDelta(first, wrong), null);
});

test("match update parsing rejects invalid targets, revisions, tails and fields", () => {
  const revision = {
    schemaVersion: 2,
    type: "revision",
    inviteId: "invite-10",
    matchId: "invite-10",
    revision: 1,
  };
  const host = { playerId: "host-login", from: 0, append: "a", fen: "later" };
  const delta = {
    ...revision,
    type: "delta",
    baseRevision: 0,
    host,
    guest: null,
  };
  assert.equal(isMatchSyncUpdate(revision), true);
  assert.equal(isMatchSyncUpdate(delta), true);
  for (const bad of [
    { ...revision, schemaVersion: 1 },
    { ...revision, matchId: "other" },
    { ...revision, revision: -1 },
    { ...revision, revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...revision, extra: "unexpected" },
    { ...delta, baseRevision: 1 },
    { ...delta, revision: 3 },
    { ...delta, host: null },
    { ...delta, guest: host },
    ...[
      { playerId: "bad/id" },
      { from: -1 },
      { from: 1.5 },
      { from: 65_536 },
      { fen: "" },
      { fen: "x".repeat(16_385) },
      { sessionCreation: true },
      ...[
        "",
        "-a",
        "a-",
        "a--b",
        "x".repeat(65_537),
        "a-".repeat(2048) + "a",
      ].map((append) => ({ append })),
    ].map((change) => ({ ...delta, host: { ...host, ...change } })),
  ])
    assert.equal(isMatchSyncUpdate(bad), false);
  const first = createMatchSyncSnapshot(metadata(), "invite-10", match, null);
  for (const flatMovesString of ["x".repeat(65_535), "a-".repeat(2047) + "a"]) {
    const previous = { ...first, hostMatch: { ...match, flatMovesString } };
    const update = {
      ...delta,
      host: { ...host, from: flatMovesString.length },
    };
    assert.ok(isMatchSyncUpdate(update) && update.type === "delta");
    assert.equal(applyMatchSyncDelta(previous, update), null);
  }
});
