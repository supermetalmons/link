import assert from "node:assert/strict";
import test from "node:test";
import { INVITE_METADATA_REFRESH_MS } from "@mons/shared/invite-metadata";
import { INVITE_WAGERS_REFRESH_MS } from "@mons/shared/invite-wagers";
import { MATCH_SYNC_REFRESH_MS } from "@mons/shared/match-sync";
import {
  normalizeInviteMetadata,
  sameInviteMetadata,
} from "../src/inviteMetadata.ts";
import { createMatchSyncSnapshot } from "../src/matchSync.ts";
import {
  admitSnapshot,
  recentMatchSnapshot,
  inviteReadIsCurrent,
  wagersAreFresh,
} from "../src/snapshotAdmission.ts";
import { SnapshotSource, type SnapshotVersion } from "../src/snapshotSource.ts";
import { inviteDocumentFixture } from "./inviteDocumentFixture.ts";
import { publicMatchFixture } from "./matchRecordFixture.ts";

const inviteId = "room";
const metadata = normalizeInviteMetadata(
  inviteId,
  inviteDocumentFixture({ hostId: "white", guestId: "black" }),
);
assert.equal(metadata.status, "ok");
const match = {
  status: "ok" as const,
  metadata,
  snapshot: createMatchSyncSnapshot(
    metadata,
    inviteId,
    publicMatchFixture({}),
    publicMatchFixture({ color: "black" }),
  ),
};

test("semantic metadata ignores room numbering but includes private and rematch changes", () => {
  const same = {
    ...metadata,
    snapshot: { ...metadata.snapshot, revision: 42 },
  };
  assert(sameInviteMetadata(metadata, same, "bootstrap"));
  assert(!sameInviteMetadata(metadata, same, "room"));
  assert(
    !sameInviteMetadata(
      metadata,
      { ...metadata, passwordProtected: true },
      "room",
    ),
  );
  assert(
    !sameInviteMetadata(
      metadata,
      { ...same, automatchOperationIds: { white: "changed" } },
      "bootstrap",
    ),
  );
  assert(
    !sameInviteMetadata(
      metadata,
      {
        ...same,
        snapshot: {
          ...same.snapshot,
          guestRematches: { state: "open", indices: [1] },
        },
      },
      "bootstrap",
    ),
  );
});

test("prefetch and wager lifetimes have independent exclusive deadlines and versions", () => {
  const planned = {
    inviteId,
    refreshGeneration: 1,
    invalidationGeneration: 2,
    startedAt: 100,
  };
  assert(
    inviteReadIsCurrent(planned, planned, 99 + INVITE_METADATA_REFRESH_MS),
  );
  assert(
    !inviteReadIsCurrent(planned, planned, 100 + INVITE_METADATA_REFRESH_MS),
  );
  assert(
    !inviteReadIsCurrent(planned, { ...planned, refreshGeneration: 2 }, 101),
  );
  assert(
    !inviteReadIsCurrent(
      planned,
      { ...planned, invalidationGeneration: 3 },
      101,
    ),
  );

  const current = { version: 3 };
  const wagers = {
    metadata: current,
    startedAt: 0,
    wagers: { status: "ok" as const },
  };
  assert(wagersAreFresh(wagers, current, INVITE_WAGERS_REFRESH_MS - 1));
  assert(!wagersAreFresh(wagers, current, INVITE_WAGERS_REFRESH_MS));
  assert(!wagersAreFresh(wagers, { ...current, version: 4 }, 1));
  assert(!wagersAreFresh(wagers, null, 1));
});

test("match snapshots must be recent, idle and aligned with the invite", () => {
  const version = { generation: 1, inviteGeneration: 2, sourceEpoch: 3 };
  const read = { ...version, checkedAt: 0, result: match };
  const now = MATCH_SYNC_REFRESH_MS - 1;
  assert.equal(recentMatchSnapshot(read, 2, now, 0), match);
  assert.equal(recentMatchSnapshot(read, 2, now, 1), null);
  assert.equal(recentMatchSnapshot(read, 2, now + 1), null);
  assert.equal(recentMatchSnapshot(read, 3, now), null);
  assert.equal(
    recentMatchSnapshot({ ...read, pending: Promise.resolve(match) }, 2, now),
    null,
  );
});

test("only superseded reads retry, with bounded attempts", async () => {
  const attempts: boolean[] = [];
  assert.equal(
    await admitSnapshot(
      async (fresh) => {
        attempts.push(fresh);
        return null;
      },
      () => 503,
    ),
    503,
  );
  assert.deepEqual(attempts, [false, true, true]);
  let calls = 0;
  await assert.rejects(
    admitSnapshot(
      async () => {
        calls++;
        throw new Error("failed");
      },
      () => 503,
    ),
    /failed/,
  );
  assert.equal(calls, 1);
});

test("queued reads coalesce, active reads can be superseded and a rejection releases the queue", async () => {
  const source = new SnapshotSource<SnapshotVersion>();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const first = source.read(async () => {
    const version = source.beginRefresh();
    started.resolve();
    await gate.promise;
    return source.publish(version);
  });
  const refresh = async () => source.publish(source.beginRefresh());
  assert.equal(source.read(refresh), first);
  await started.promise;
  source.invalidate();
  const second = source.read(refresh);
  assert.notEqual(second, first);
  assert.equal(source.pending, second);
  gate.resolve();
  await assert.rejects(first, /snapshot-superseded/);
  assert.equal(await second, source.current);
  assert.equal(source.pending, null);
  source.invalidate();
  assert.equal(source.current, null);
});
