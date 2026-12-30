import { assertDurableMatchState } from "./matchStateAuthority.ts";
import { AuthApiFailure } from "./authErrors.ts";
import {
  conflictsWithMatchRoom,
  readArchivedMatchStates,
  readMatchStateControl,
  readMatchStateRouteSnapshot,
  type MatchStateControl,
} from "./matchStateD1.ts";
import {
  getMatchStateRpc,
  unwrapMatchStateRpc,
  decodeRoutedMatchRecords,
} from "./matchStateRpc.ts";
import type { RetainedMatchValue } from "./matchRecordCodec.ts";
import type { ReadMatchSnapshotRequest } from "@mons/shared/game-sessions";
import { MAX_MATCH_STATE_RECORD_READS } from "./matchStateTypes.ts";
import { isCanonicalLoginUid, isSafeRecordKey } from "./recordKeys.ts";
import { runMatchStateReads } from "./matchStateReadPool.ts";

export type MatchStateReadTiming = {
  attempts: number;
  authorityReads: number;
  authorityMs: number;
};

type MatchStateReadOptions = {
  signal?: AbortSignal;
  timing?: MatchStateReadTiming;
};

export function readCurrentMatchState<T>(
  env: Env,
  read: (control: MatchStateControl) => Promise<T>,
  options: MatchStateReadOptions = {},
): Promise<T> {
  return readCurrentMatchStateSnapshot(
    env,
    async () => ({
      control: await readMatchStateControl(env.PROFILE_GAMES_DB),
    }),
    ({ control }) => read(control),
    options,
  );
}

async function readCurrentMatchStateSnapshot<
  T,
  Snapshot extends { control: MatchStateControl },
>(
  env: Env,
  loadSnapshot: () => Promise<Snapshot>,
  read: (snapshot: Snapshot) => Promise<T>,
  options: MatchStateReadOptions,
): Promise<T> {
  let authorityStartedAt: number | null = null;
  const finishAuthorityRead = () => {
    if (options.timing && authorityStartedAt !== null) {
      options.timing.authorityMs += Date.now() - authorityStartedAt;
      authorityStartedAt = null;
    }
  };
  const measureAuthorityRead = async <Value>(
    load: () => Promise<Value>,
  ): Promise<Value> => {
    if (options.timing) {
      authorityStartedAt = Date.now();
      options.timing.authorityReads++;
    }
    try {
      return await load();
    } finally {
      finishAuthorityRead();
    }
  };
  const readControl = () =>
    measureAuthorityRead(() => readMatchStateControl(env.PROFILE_GAMES_DB));
  try {
    return await withReadCancellation(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        options.signal?.throwIfAborted();
        if (options.timing) options.timing.attempts++;
        const snapshot = await measureAuthorityRead(async () => {
          const snapshot = await loadSnapshot();
          assertDurableMatchState(snapshot.control);
          return snapshot;
        });
        const { control } = snapshot;
        options.signal?.throwIfAborted();
        let result: T;
        try {
          result = await read(snapshot);
        } catch (error) {
          options.signal?.throwIfAborted();
          const latest = await readControl();
          options.signal?.throwIfAborted();
          if (
            latest.backend !== control.backend ||
            latest.epoch !== control.epoch
          )
            continue;
          throw error;
        }
        options.signal?.throwIfAborted();
        const latest = await readControl();
        options.signal?.throwIfAborted();
        if (
          latest.backend === control.backend &&
          latest.epoch === control.epoch
        )
          return result;
      }
      throw new Error("match-state-read-authority-changed");
    }, options.signal);
  } finally {
    finishAuthorityRead();
  }
}

export async function readMatchStateRecord(
  env: Env,
  request: ReadMatchSnapshotRequest,
  options: { signal?: AbortSignal } = {},
): Promise<RetainedMatchValue> {
  return (await readMatchStateRecords(env, [request], options))[0]!;
}

async function withReadCancellation<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return read();
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([read(), cancelled]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function readMatchStateRecords(
  env: Env,
  inputs: readonly ReadMatchSnapshotRequest[],
  {
    signal,
    rematchInviteId,
  }: { signal?: AbortSignal; rematchInviteId?: string | undefined } = {},
): Promise<RetainedMatchValue[]> {
  signal?.throwIfAborted();
  if (!Array.isArray(inputs) || inputs.length > MAX_MATCH_STATE_RECORD_READS)
    throw new Error("match-state-invalid-read-batch");
  for (const input of inputs) {
    if (
      !input ||
      !isCanonicalLoginUid(input.playerId) ||
      !isSafeRecordKey(input.matchId)
    )
      throw new Error("match-state-invalid-read-target");
  }
  if (inputs.length === 0) return [];
  return readCurrentMatchStateSnapshot(
    env,
    () =>
      readMatchStateRouteSnapshot(
        env.PROFILE_GAMES_DB,
        inputs,
        rematchInviteId === undefined ? "published" : { rematchInviteId },
      ),
    async ({ control, routes }) => {
      const results: RetainedMatchValue[] = Array(inputs.length).fill(null);
      const rooms = new Map<
        string,
        Array<{ input: ReadMatchSnapshotRequest; index: number }>
      >();
      const archived: Array<{
        input: ReadMatchSnapshotRequest;
        index: number;
      }> = [];
      const reads: Array<() => Promise<void>> = [];
      for (const [index, route] of routes.entries()) {
        if (!route) continue;
        if (route.epoch !== control.epoch)
          throw new Error("match-state-route-epoch-conflict");
        if (
          rematchInviteId !== undefined &&
          conflictsWithMatchRoom(route, rematchInviteId)
        )
          throw new AuthApiFailure(
            409,
            "failed-precondition",
            "rematch-match-invalid",
          );
        const input = inputs[index];
        if (route.kind === "archive") {
          archived.push({ input, index });
        } else {
          if (!route.inviteId) throw new Error("match-state-route-invalid");
          const entries = rooms.get(route.inviteId) || [];
          entries.push({ input, index });
          rooms.set(route.inviteId, entries);
        }
      }
      if (archived.length > 0) {
        reads.push(async () => {
          const records = await readArchivedMatchStates(
            env.PROFILE_GAMES_DB,
            archived.map(({ input }) => input),
            signal,
          );
          for (const [offset, entry] of archived.entries())
            results[entry.index] = records[offset]!;
        });
      }
      for (const [inviteId, entries] of rooms) {
        reads.push(async () => {
          const records = unwrapMatchStateRpc(
            await getMatchStateRpc(env, inviteId).readCanonicalMatchRecords({
              inviteId,
              epoch: control.epoch,
              requests: entries.map(({ input }) => input),
            }),
            (value) => decodeRoutedMatchRecords(value, entries.length),
          );
          for (const [offset, entry] of entries.entries()) {
            const record = records[offset]!;
            results[entry.index] = record;
          }
        });
      }
      await runMatchStateReads(reads, signal);
      return results;
    },
    { ...(signal ? { signal } : {}) },
  );
}
