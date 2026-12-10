import type { SpawnSyncReturns } from "node:child_process";
import { resolve } from "node:path";

type SpawnResult = Pick<SpawnSyncReturns<Buffer>, "error" | "status">;
export type ProcessEnvironment = Record<string, string | undefined>;
export type CommandRuntime = {
  spawn: (
    command: string,
    args: string[],
    options: {
      cwd: string;
      env: ProcessEnvironment;
      stdio: "inherit";
      shell: false;
    },
  ) => SpawnResult;
};

export class DeployError extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "DeployError";
    this.exitCode = exitCode;
  }
}

function stripEnvironment(source: ProcessEnvironment): ProcessEnvironment {
  return Object.fromEntries(
    Object.entries(source).filter(([name]) => {
      const key = name.toUpperCase();
      return !(
        /^(?:VITE_|CLOUDFLARE_|CF_|WRANGLER_|MONS_RELEASE_)/.test(key) ||
        [
          "DOTENV_KEY",
          "NODE_ENV",
          "NODE_OPTIONS",
          "NODE_PATH",
          "DEBUG",
        ].includes(key)
      );
    }),
  );
}

export function createBuildEnvironment(
  source: ProcessEnvironment,
  now: () => number,
): ProcessEnvironment {
  return {
    ...stripEnvironment(source),
    NODE_ENV: "production",
    MONS_RELEASE_BUILD: "1",
    CF_SEND_TELEMETRY: "false",
    VITE_APPLE_CLIENT_ID: "",
    VITE_APP_TITLE: "",
    VITE_BUILD_DATETIME: String(Math.floor(now() / 1000)),
  };
}

export function createCliEnvironment(
  source: ProcessEnvironment,
  accountId: string,
  token?: string,
): ProcessEnvironment {
  return {
    ...stripEnvironment(source),
    CI: "1",
    CF_SEND_TELEMETRY: "false",
    WRANGLER_LOG_SANITIZE: "true",
    WRANGLER_SEND_METRICS: "false",
    CLOUDFLARE_ACCOUNT_ID: accountId,
    ...(token === undefined ? {} : { CLOUDFLARE_API_TOKEN: token }),
  };
}

export function readTokenFile(
  tokenFile: string,
  readFile: (path: string, encoding: "utf8") => string,
): string {
  let token: string;
  try {
    token = readFile(resolve(tokenFile), "utf8").trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new DeployError(`Unable to read --token-file: ${detail}`);
  }
  if (!token || /[\r\n]/.test(token))
    throw new DeployError(
      "The Cloudflare token file must contain one bearer token.",
    );
  return token;
}

export function runCommand(
  command: string,
  args: string[],
  cwd: string,
  environment: ProcessEnvironment,
  label: string,
  runtime: CommandRuntime,
): void {
  const result = runtime.spawn(command, args, {
    cwd,
    env: environment,
    stdio: "inherit",
    shell: false,
  });
  if (result.error)
    throw new DeployError(`${label} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    const exitCode = result.status ?? 1;
    throw new DeployError(
      `${label} failed with exit code ${exitCode}.`,
      exitCode,
    );
  }
}

export function reportDeployError(error: unknown, prefix: string): void {
  const exitCode = error instanceof DeployError ? error.exitCode : 1;
  const message =
    error instanceof Error ? error.message : "Unexpected failure.";
  if (exitCode === 0) console.log(message);
  else console.error(`\n[${prefix}] ${message}\n`);
  process.exitCode = exitCode;
}
