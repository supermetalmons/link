export function requireUnfilteredTests(suite: string) {
  const options = process.env.NODE_OPTIONS?.replace(/["\\]/g, "");
  const filter = [options, ...process.execArgv]
    .join(" ")
    .replaceAll("_", "-")
    .match(
      /--(?:experimental-)?test-(?:name-pattern|skip-pattern|tag-filter|only|rerun-failures|shard)\b/,
    );
  if (filter)
    throw new Error(
      `${suite} requires every case. Remove ${filter[0]} and retry.`,
    );
}
