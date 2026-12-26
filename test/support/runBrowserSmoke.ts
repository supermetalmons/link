import { statSync } from "node:fs";
import { resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const suites = process.argv.slice(2);
if (
  !suites.length ||
  suites.some((file) => !file.endsWith(".browser.mjs") || file.startsWith("-"))
)
  throw new Error("Pass the browser smoke suite files without test filters.");

const filter = [process.env.NODE_OPTIONS, ...process.execArgv]
  .join(" ")
  .replaceAll("_", "-")
  .match(
    /--(?:experimental-)?test-(?:name-pattern|skip-pattern|tag-filter|only|rerun-failures|shard)\b/,
  );
if (filter)
  throw new Error(
    `Browser smoke tests require every case. Remove ${filter[0]} and retry.`,
  );

const files = suites.map((file) => resolve(file));
for (const file of files) {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile())
    throw new Error(`Browser smoke suite missing or not a file: ${file}`);
}

process.env.MONS_BROWSER_SMOKE = "1";
const pending = new Set(files);
const tests = run({
  files,
  concurrency: 1,
  isolation: "process",
  execArgv: ["--import", new URL("./browserTest.ts", import.meta.url).href],
});
process.exitCode = 1;
let hasDisallowedDirective = false;
tests.on("test:complete", (result) => {
  const directive = ["skip", "todo", "expectFailure"].find((key) =>
    Object.hasOwn(result, key),
  );
  if (!directive) return;
  hasDisallowedDirective = true;
  console.error(
    `Browser smoke ${result.details.type} "${result.name}" was marked ${directive}.`,
  );
});
tests.on("test:summary", ({ file, success, counts }) => {
  const passed = success && counts.passed > 0 && counts.passed === counts.tests;
  if (file !== undefined) {
    if (passed) pending.delete(file);
  } else if (passed && !pending.size && !hasDisallowedDirective) {
    process.exitCode = 0;
  } else if (pending.size) {
    console.error(
      `Browser smoke suites without a full pass: ${[...pending].join(", ")}`,
    );
  }
});
tests.pipe(new spec()).pipe(process.stdout);
