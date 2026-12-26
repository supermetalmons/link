import type { MiningSnapshot } from "@mons/shared/mining";

let revision = 0;

// Profile copies retain the mining object, including when auth restoration reuses a cached read.
const reads = new WeakMap<MiningSnapshot, number>();

export const nextMiningRevision = () => ++revision;

export function recordMiningRead(
  mining: MiningSnapshot | undefined,
  startedAt: number,
): void {
  if (mining) reads.set(mining, startedAt);
}

export function miningReadRevision(mining: MiningSnapshot): number {
  let startedAt = reads.get(mining);
  if (startedAt === undefined) {
    startedAt = nextMiningRevision();
    reads.set(mining, startedAt);
  }
  return startedAt;
}
