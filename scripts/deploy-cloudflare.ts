import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createReleaseRuntime,
  executeRelease,
  VERSION_ID,
} from "./cloudflare/release.ts";
import { DeployError, reportDeployError } from "./cloudflare/runtime.ts";

type CliOptions = {
  mode: "dry-run" | "preview" | "production";
  tokenFile?: string;
  versionId?: string;
  prebuilt?: boolean;
};
function usage(): string {
  return [
    "Build and deploy the mons.link frontend with the pinned Cloudflare CLI.",
    "",
    "Usage:",
    "  npm run deploy -- dry-run [--prebuilt]",
    "  npm run deploy -- preview [--prebuilt] [--token-file /path/to/cloudflare-token]",
    "  npm run deploy -- production [--prebuilt]",
    "  npm run deploy -- production --version-id <candidate-version-id> [--token-file /path/to/cloudflare-token]",
    "",
    "Authentication: --token-file, CLOUDFLARE_API_TOKEN, or the existing cf login.",
  ].join("\n");
}

export function parseArgs(argv: string[]): CliOptions {
  if (argv.includes("-h") || argv.includes("--help"))
    throw new DeployError(usage(), 0);
  const mode = argv[0];
  if (mode !== "dry-run" && mode !== "preview" && mode !== "production")
    throw new DeployError(
      `Expected one deployment mode: dry-run, preview, or production.\n\n${usage()}`,
      2,
    );
  const options: CliOptions = { mode };
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--prebuilt" && !options.prebuilt) {
      options.prebuilt = true;
      continue;
    }
    if (arg !== "--token-file" && arg !== "--version-id")
      throw new DeployError(
        `Unknown or duplicate argument: ${arg}\n\n${usage()}`,
        2,
      );
    const value = argv[++index];
    if (!value || value.startsWith("--"))
      throw new DeployError(`Missing value for ${arg}.`, 2);
    const key = arg === "--token-file" ? "tokenFile" : "versionId";
    if (options[key]) throw new DeployError(`Duplicate argument: ${arg}.`, 2);
    options[key] = value;
  }
  if (options.versionId && mode !== "production")
    throw new DeployError("--version-id is only valid in production mode.", 2);
  if (options.versionId && !VERSION_ID.test(options.versionId))
    throw new DeployError("--version-id must be a Worker UUID.", 2);
  if (options.versionId && options.prebuilt)
    throw new DeployError(
      "--prebuilt cannot be combined with --version-id.",
      2,
    );
  return options;
}

export async function execute(
  argv: string[],
  dependencies = createReleaseRuntime("frontend"),
): Promise<void> {
  const { mode, ...options } = parseArgs(argv);
  await executeRelease(
    {
      ...options,
      operation:
        mode === "dry-run"
          ? "dry-run"
          : mode === "preview"
            ? "upload"
            : options.versionId
              ? "promote"
              : "upload-promote",
    },
    dependencies,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  execute(process.argv.slice(2)).catch((error: unknown) =>
    reportDeployError(error, "deploy"),
  );
