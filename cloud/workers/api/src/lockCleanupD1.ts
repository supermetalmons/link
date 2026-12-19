export async function hasExpiredLocks(
  db: Pick<D1Database, "withSession">,
  eligibleLocksSql: string,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .withSession("first-primary")
    .prepare(`SELECT EXISTS (${eligibleLocksSql}) AS due`)
    .bind(nowMs)
    .all<{ due: number }>();
  const due = result.results[0]?.due;
  if (
    !result.success ||
    result.results.length !== 1 ||
    (due !== 0 && due !== 1)
  )
    throw new Error("lock-cleanup-check-unavailable");
  return due === 1;
}
