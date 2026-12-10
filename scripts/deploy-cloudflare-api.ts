import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createReleaseRuntime,
  executeRelease,
  VERSION_ID,
  type ReleaseOptions,
} from "./cloudflare/release.ts";
import { DeployError, reportDeployError } from "./cloudflare/runtime.ts";

export function parseApiReleaseArgs(argv: string[]): ReleaseOptions {
  if (argv.includes("-h") || argv.includes("--help"))
    throw new DeployError(
      "Usage: deploy-cloudflare-api.ts <dry-run|upload|promote|triggers> [--prebuilt] [--version-id <Worker UUID>]",
      0,
    );
  const operation = argv[0];
  if (
    operation !== "dry-run" &&
    operation !== "upload" &&
    operation !== "promote" &&
    operation !== "triggers"
  )
    throw new DeployError(
      "Expected one API release operation: dry-run, upload, promote, or triggers.",
      2,
    );
  const options: ReleaseOptions = { operation };
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--prebuilt" && !options.prebuilt) {
      options.prebuilt = true;
      continue;
    }
    if (arg !== "--version-id" || options.versionId)
      throw new DeployError(`Unknown or duplicate argument: ${arg}.`, 2);
    const value = argv[++index];
    if (!value || !VERSION_ID.test(value))
      throw new DeployError("--version-id must be a Worker UUID.", 2);
    options.versionId = value;
  }
  if (operation === "promote" && (!options.versionId || options.prebuilt))
    throw new DeployError(
      "Promotion requires --version-id and does not accept --prebuilt.",
      2,
    );
  if (operation !== "promote" && options.versionId)
    throw new DeployError("--version-id is only valid for promotion.", 2);
  return options;
}

export async function executeApiRelease(
  argv: string[],
  dependencies = createReleaseRuntime("api"),
): Promise<void> {
  await executeRelease(parseApiReleaseArgs(argv), dependencies);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  executeApiRelease(process.argv.slice(2)).catch((error: unknown) =>
    reportDeployError(error, "deploy:api"),
  );
