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

type ProfileRetry = { ids: string[]; isolated: boolean; delayMs: number };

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
      inFlight: new Set<string>(),
      retries: new Map<ReturnType<typeof setTimeout>, ProfileRetry>(),
      profileIds: new Map<string, string>(),
    }),
    [key, modalState],
  );
  const [, refresh] = useState(0);

  useEffect(
    () => () => {
      cache.active.clear();
      for (const timer of cache.retries.keys()) clearTimeout(timer);
      cache.retries.clear();
    },
    [cache],
  );

  useEffect(() => {
    cache.active = new Set(ids);
    const isActive = (id: string) => cache.active.has(id);
    const pending = new Set(cache.inFlight);
    for (const [timer, retry] of cache.retries) {
      if (!retry.ids.some(isActive)) {
        clearTimeout(timer);
        cache.retries.delete(timer);
        continue;
      }
      for (const id of retry.ids) pending.add(id);
    }

    const request = async (
      group: string[],
      retryDelayMs = 2_000,
      isolated = false,
    ) => {
      if (!group.length) return;
      for (const id of group) cache.inFlight.add(id);
      let resolved;
      try {
        resolved = await connection.resolveProfileIds(group);
      } catch (error) {
        const failed = group.filter(isActive);
        if (!failed.length) return;
        const split = group.length > 1 && isUnresolvableProfileBatch(error);
        const delay = split && cache.profileIds.size > 0 ? 2_000 : retryDelayMs;
        if (!split && !isolated) {
          for (const [timer, retry] of cache.retries) {
            if (retry.isolated) continue;
            if (retry.delayMs >= delay) {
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
          const nextDelay = Math.min(delay * 2, 30_000);
          if (!split) {
            for (const batch of profileIdBatches(remaining)) {
              void request(batch, nextDelay, isolated);
            }
            return;
          }
          const middle = Math.ceil(remaining.length / 2);
          void request(remaining.slice(0, middle), nextDelay, true);
          void request(remaining.slice(middle), nextDelay, true);
        }, delay);
        cache.retries.set(timer, {
          ids: failed,
          isolated: split || isolated,
          delayMs: delay,
        });
        return;
      } finally {
        for (const id of group) cache.inFlight.delete(id);
      }
      if (!group.some(isActive)) return;
      const next = new Map(cache.profileIds);
      group.forEach((id, index) => {
        if (isActive(id)) next.set(id, resolved[index] ?? "");
      });
      cache.profileIds = next;
      refresh((value) => value + 1);
    };
    const missing = ids.filter(
      (id) => !pending.has(id) && !cache.profileIds.has(id),
    );
    for (const group of profileIdBatches(missing)) void request(group);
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
