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

export function eventProfileQuery(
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
  const ids =
    key && event
      ? getEventProfileIdsToResolve(event, profileId, loginUid).sort()
      : [];
  return { key, ids, event, profileId, loginUid, modalState };
}

type ProfileLookupRuntime = {
  resolveProfileIds(ids: string[]): Promise<readonly (string | null)[]>;
  schedule(callback: () => void, delay: number): number;
  cancel(timer: number): void;
  refresh(): void;
};

export function createEventProfileLookup(
  key: string | null,
  modalState: EventModalState,
  { resolveProfileIds, schedule, cancel, refresh }: ProfileLookupRuntime,
) {
  const cache = {
    active: new Set<string>(),
    inFlight: new Set<string[]>(),
    queue: [] as ProfileBatch[],
    retries: new Map<number, ProfileBatch>(),
    profileIds: new Map<string, string>(),
  };

  function dispose() {
    cache.active.clear();
    cache.queue.length = 0;
    for (const timer of cache.retries.keys()) cancel(timer);
    cache.retries.clear();
  }

  function update(ids: readonly string[]) {
    cache.active = new Set(ids);
    const isActive = (id: string) => cache.active.has(id);
    const pending = new Set([...cache.inFlight].flat());
    cache.queue = cache.queue.filter((batch) => batch.ids.some(isActive));
    for (const batch of cache.queue) {
      for (const id of batch.ids) pending.add(id);
    }
    for (const [timer, retry] of cache.retries) {
      if (!retry.ids.some(isActive)) {
        cancel(timer);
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
        resolved = await resolveProfileIds(group);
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
        refresh();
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
          cancel(timer);
          cache.retries.delete(timer);
          failed.push(...retry.ids);
          break;
        }
      }
      const timer = schedule(() => {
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
  }

  let previous:
    | {
        resolved: Map<string, string>;
        ids: string[];
        profileIds: EventProfileIds;
      }
    | undefined;

  function read({
    event,
    profileId,
    loginUid,
    ids: roster,
  }: ReturnType<typeof eventProfileQuery>) {
    const resolved = cache.profileIds;
    const ids =
      previous &&
      previous.ids.length === roster.length &&
      previous.ids.every((id, index) => roster[index] === id)
        ? previous.ids
        : roster;
    if (!previous || previous.ids !== ids || previous.resolved !== resolved) {
      const profileIds = ids.length
        ? Object.fromEntries(
            ids
              .filter((id) => resolved.has(id))
              .map((id) => [id, resolved.get(id)!]),
          )
        : EMPTY_PROFILE_IDS;
      previous = { resolved, ids, profileIds };
    }
    const { profileIds } = previous;
    const membershipResolved = !!(
      event &&
      getEventParticipant(event, profileId, loginUid, profileIds) &&
      (event.createdByProfileId === profileId ||
        Object.hasOwn(profileIds, event.createdByProfileId))
    );
    return {
      ids,
      profileIds,
      pending:
        key !== null &&
        !membershipResolved &&
        ids.some((id) => !resolved.has(id)),
    };
  }

  return { key, modalState, read, update, dispose };
}
