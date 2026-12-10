import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCloudflareToken } from "./cloudflare/auth.ts";
import { createReleaseRuntime } from "./cloudflare/release.ts";
import {
  createCliEnvironment,
  DeployError,
  reportDeployError,
  runCommand,
} from "./cloudflare/runtime.ts";

const GROUPS = new Set(["d1", "queues", "workflows", "observability"]);

export function maintenanceArgs(argv: string[], repoRoot: string): string[] {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0]!))
    throw new DeployError(
      "Usage: npm run cf:maintenance -- <d1|queues|workflows|observability> <command> [...arguments]\nD1 migration operations require --dir, resolved from the repository root; use absolute paths for other file arguments.",
      0,
    );
  if (
    !GROUPS.has(argv[0] || "") ||
    argv.length < 2 ||
    argv[1]!.startsWith("-") ||
    argv.includes("--")
  )
    throw new DeployError(
      "Choose a Cloudflare maintenance resource command.",
      2,
    );
  if (
    argv.some((arg) =>
      /^--(?:account(?:-id)?|profile|temporary-account|event-code|local|persist-to)(?:=|$)/.test(
        arg,
      ),
    )
  )
    throw new DeployError(
      "Maintenance commands use the tracked production context.",
      2,
    );
  const args = [...argv];
  if (args[0] === "d1" && args[1] === "migrations") {
    let hasDirectory = false;
    for (let index = 2; index < args.length; index++) {
      const arg = args[index]!;
      if (arg !== "--dir" && !arg.startsWith("--dir=")) continue;
      const directory = arg === "--dir" ? args[++index] : arg.slice(6);
      if (!directory || directory.startsWith("--"))
        throw new DeployError("Missing D1 migration directory.", 2);
      hasDirectory = true;
      args[index] =
        arg === "--dir"
          ? resolve(repoRoot, directory)
          : `--dir=${resolve(repoRoot, directory)}`;
    }
    if (!hasDirectory)
      throw new DeployError("D1 migrations require an explicit --dir.", 2);
  }
  return args;
}

export function createMaintenanceRuntime() {
  const runtime = createReleaseRuntime("api");
  return {
    ...runtime,
    resolveToken: () => resolveCloudflareToken({ cwd: runtime.repoRoot }),
  };
}

export async function executeMaintenance(
  argv: string[],
  runtime = createMaintenanceRuntime(),
): Promise<void> {
  const args = maintenanceArgs(argv, runtime.repoRoot);
  const { accountId } = await runtime.readIdentity();
  const token = await runtime.resolveToken();
  if (!token.trim() || /[\r\n]/.test(token))
    throw new DeployError(
      "Cloudflare authentication did not supply a valid bearer token.",
    );
  const directory = runtime.createStage();
  try {
    runCommand(
      runtime.cfExecutable,
      args,
      directory,
      createCliEnvironment(runtime.processEnv, accountId, token),
      "Cloudflare maintenance",
      runtime,
    );
  } finally {
    runtime.removeStage(directory);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  executeMaintenance(process.argv.slice(2)).catch((error: unknown) =>
    reportDeployError(error, "cf:maintenance"),
  );
