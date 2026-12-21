import { expect, vi } from "vitest";
import { measureD1Phase } from "../src/d1Telemetry.ts";

export function observeRoomPrefetches(db: D1Database) {
  let prefetches = 0;
  const open = db.withSession.bind(db);
  vi.spyOn(db, "withSession").mockImplementation((constraint) => {
    const session = open(constraint);
    const batch = session.batch.bind(session);
    vi.spyOn(session, "batch").mockImplementation(async (statements) => {
      const results = await batch<{ prefetch?: number | null }>(statements);
      for (const result of results)
        for (const row of result.results) if (row.prefetch === 1) prefetches++;
      return results;
    });
    return session;
  });

  return async function measureRead<T>(
    phase: string,
    expectedPrefetches: 0 | 1,
    read: () => Promise<T>,
  ): Promise<T> {
    const before = prefetches;
    const result = await measureD1Phase(phase, read);
    expect(prefetches - before, `invite prefetches during ${phase}`).toBe(
      expectedPrefetches,
    );
    return result;
  };
}
