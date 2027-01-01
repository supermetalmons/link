import { useEffect, useMemo, useState } from "react";
import { profileClient } from "../../connection/connection";
import { createEventProfileLookup, eventProfileQuery } from "./eventProfileIds";

export function useEventProfileIds(
  ...args: Parameters<typeof eventProfileQuery>
) {
  const query = eventProfileQuery(...args);
  const { key, modalState } = query;
  const [, refresh] = useState(0);
  const lookup = useMemo(
    () =>
      createEventProfileLookup(key, modalState, {
        resolveProfileIds: (ids) => profileClient.resolveProfileIds(ids),
        schedule: (callback, delay) => window.setTimeout(callback, delay),
        cancel: (timer) => window.clearTimeout(timer),
        refresh: () => refresh((value) => value + 1),
      }),
    [key, modalState],
  );
  const { ids, profileIds, pending } = lookup.read(query);
  useEffect(() => lookup.dispose, [lookup]);
  useEffect(() => lookup.update(ids), [lookup, ids]);
  return { profileIds, pending };
}
