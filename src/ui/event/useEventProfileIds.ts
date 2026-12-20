import { useEffect, useMemo, useState } from "react";
import { connection } from "../../connection/connection";
import type { EventRecord } from "../../connection/connectionModels";
import {
  isUnresolvableProfileBatch,
  profileIdBatches,
} from "../../services/profileApi";
import type { EventModalState } from "./modalState";
import {
  getEventParticipant,
  getEventProfileIdsToResolve,
  type EventProfileIds,
} from "./eventState";

const EMPTY_PROFILE_IDS: EventProfileIds = {};
const INITIAL_RETRY_DELAY_MS = 2_000;
const MAX_CONCURRENT_PROFILE_BATCHES = 4;

type ProfileBatch = { ids: string[]; isolated: boolean; delayMs: number };

function readProfileLookupIds(serialized: string): string[] {
  const value: unknown = JSON.parse(serialized);
  if (
    !Array.isArray(value) ||
    !value.every((id: unknown): id is string => typeof id === "string")
  ) {
    throw new TypeError("invalid-event-profile-ids");
  }
  return value;
}

export function useEventProfileIds(
  event: EventRecord | null,
  profileId: string,
  loginUid: string,
  modalState: EventModalState,
) {
  const key =
    event &&
    profileId &&
    modalState.isOpen &&
    event.eventId === modalState.eventId
      ? JSON.stringify([event.eventId, profileId, loginUid])
      : null;
  const lookupKey =
    key && event
      ? JSON.stringify(
          getEventProfileIdsToResolve(event, profileId, loginUid).sort(),
        )
      : null;
  const ids = useMemo(
    () => (lookupKey ? readProfileLookupIds(lookupKey) : []),
    [lookupKey],
  );
  const cache = useMemo(
    () => ({
      key,
      modalState,
      active: new Set<string>(),
      inFlight: new Set<string[]>(),
      queue: [] as ProfileBatch[],
      retries: new Map<ReturnType<typeof setTimeout>, ProfileBatch>(),
      profileIds: new Map<string, string>(),
    }),
    [key, modalState],
  );
  const [, refresh] = useState(0);

  useEffect(
    () => () => {
      cache.active.clear();
      cache.queue.length = 0;
      for (const timer of cache.retries.keys()) clearTimeout(timer);
      cache.retries.clear();
    },
    [cache],
  );

  useEffect(() => {
    cache.active = new Set(ids);
    const isActive = (id: string) => cache.active.has(id);
    const pending = new Set([...cache.inFlight].flat());
    cache.queue = cache.queue.filter((batch) => batch.ids.some(isActive));
    for (const batch of cache.queue) {
      for (const id of batch.ids) pending.add(id);
    }
    for (const [timer, retry] of cache.retries) {
      if (!retry.ids.some(isActive)) {
        clearTimeout(timer);
        cache.retries.delete(timer);
        continue;
      }
      for (const id of retry.ids) pending.add(id);
    }

    const drain = () => {
      while (
        cache.inFlight.size < MAX_CONCURRENT_PROFILE_BATCHES &&
        cache.queue.length
      ) {
        const batch = cache.queue.shift()!;
        const group = batch.ids.filter(isActive);
        if (group.length) void request(group, batch.delayMs, batch.isolated);
      }
    };
    const enqueue = (
      group: string[],
      retryDelayMs = INITIAL_RETRY_DELAY_MS,
      isolated = false,
    ) => {
      if (!group.length) return;
      cache.queue.push({ ids: group, delayMs: retryDelayMs, isolated });
      drain();
    };
    const request = async (
      group: string[],
      retryDelayMs: number,
      isolated: boolean,
    ) => {
      cache.inFlight.add(group);
      let resolved;
      let failure: unknown;
      try {
        resolved = await connection.resolveProfileIds(group);
      } catch (error) {
        failure = error;
      } finally {
        cache.inFlight.delete(group);
        drain();
      }
      if (!group.some(isActive)) return;
      if (resolved) {
        const next = new Map(cache.profileIds);
        group.forEach((id, index) => {
          if (isActive(id)) next.set(id, resolved[index] ?? "");
        });
        cache.profileIds = next;
        refresh((value) => value + 1);
        return;
      }

      const failed = group.filter(isActive);
      if (group.length > 1 && isUnresolvableProfileBatch(failure)) {
        const middle = Math.ceil(failed.length / 2);
        enqueue(failed.slice(0, middle), INITIAL_RETRY_DELAY_MS, true);
        enqueue(failed.slice(middle), INITIAL_RETRY_DELAY_MS, true);
        return;
      }
      if (!isolated) {
        for (const [timer, retry] of cache.retries) {
          if (retry.isolated) continue;
          if (retry.delayMs >= retryDelayMs) {
            retry.ids.push(...failed);
            return;
          }
          clearTimeout(timer);
          cache.retries.delete(timer);
          failed.push(...retry.ids);
          break;
        }
      }
      const timer = setTimeout(() => {
        cache.retries.delete(timer);
        const remaining = failed.filter(isActive);
        const nextDelay = Math.min(retryDelayMs * 2, 30_000);
        for (const batch of profileIdBatches(remaining)) {
          enqueue(batch, nextDelay, isolated);
        }
      }, retryDelayMs);
      cache.retries.set(timer, {
        ids: failed,
        isolated,
        delayMs: retryDelayMs,
      });
    };
    const missing = ids.filter(
      (id) => !pending.has(id) && !cache.profileIds.has(id),
    );
    for (const group of profileIdBatches(missing)) enqueue(group);
  }, [cache, ids]);

  const resolved = cache.profileIds;
  const profileIds: EventProfileIds = useMemo(
    () =>
      ids.length
        ? Object.fromEntries(
            ids
              .filter((id) => resolved.has(id))
              .map((id) => [id, resolved.get(id)!]),
          )
        : EMPTY_PROFILE_IDS,
    [ids, resolved],
  );
  const membershipResolved = !!(
    event &&
    getEventParticipant(event, profileId, loginUid, profileIds) &&
    (event.createdByProfileId === profileId ||
      Object.hasOwn(profileIds, event.createdByProfileId))
  );
  return {
    profileIds,
    pending:
      key !== null &&
      !membershipResolved &&
      ids.some((id) => !resolved.has(id)),
  };
}
