import { fork, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CloudflareAuth } from "@cloudflare/workers-auth/cf";

const ROOT = resolve(import.meta.dirname, "../..");
const UNAVAILABLE =
  "Cloudflare authentication unavailable; run cf auth login or set CLOUDFLARE_API_TOKEN";

type AuthReader = Pick<
  CloudflareAuth,
  "setProfile" | "setTemporaryAllowed" | "getOAuthTokenFromLocalState"
>;
type ProfileReader = {
  resolve(input: { cwd: string }): string;
  configs: { exists(profile: string): boolean };
};

export async function readCfOAuthToken(
  cwd: string,
  auth: AuthReader,
  profiles: ProfileReader,
): Promise<string> {
  try {
    const profile = profiles.resolve({ cwd });
    if (!profiles.configs.exists(profile)) throw new Error(UNAVAILABLE);
    auth.setProfile(profile);
    auth.setTemporaryAllowed(false);
    const token = await auth.getOAuthTokenFromLocalState();
    if (!validToken(token)) throw new Error(UNAVAILABLE);
    return token;
  } catch {
    throw new Error(UNAVAILABLE);
  }
}

function validToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 16 * 1024 &&
    !/[\r\n]/.test(value)
  );
}

function authenticationEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { CI: "1", DO_NOT_TRACK: "1" };
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "USERPROFILE",
    "SYSTEMROOT",
    "SystemRoot",
    "WINDIR",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "CLOUDFLARE_AUTH_PROFILE",
    "CLOUDFLARE_AUTH_USE_KEYRING",
  ]) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  return environment;
}

export async function resolveCloudflareToken({
  cwd = ROOT,
  timeoutMs = 60_000,
}: { cwd?: string; timeoutMs?: number } = {}): Promise<string> {
  const configured = process.env.CLOUDFLARE_API_TOKEN;
  if (configured !== undefined && configured !== "") {
    if (!validToken(configured)) throw new Error(UNAVAILABLE);
    return configured;
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    throw new Error("invalid Cloudflare authentication timeout");
  return new Promise<string>((accept, reject) => {
    let child: ChildProcess;
    try {
      child = fork(fileURLToPath(import.meta.url), ["--resolve-token"], {
        cwd,
        execArgv: [
          "--experimental-strip-types",
          "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        ],
        env: authenticationEnvironment(),
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
    } catch {
      reject(new Error(UNAVAILABLE));
      return;
    }
    let token: string | undefined;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(UNAVAILABLE));
    }, timeoutMs);
    child.on("message", (message: unknown) => {
      if (
        message &&
        typeof message === "object" &&
        "token" in message &&
        validToken(message.token) &&
        token === undefined
      ) {
        token = message.token;
      } else {
        child.kill("SIGKILL");
        reject(new Error(UNAVAILABLE));
      }
    });
    child.once("error", () => {
      clearTimeout(timer);
      reject(new Error(UNAVAILABLE));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0 && token) accept(token);
      else reject(new Error(UNAVAILABLE));
    });
  });
}

async function resolveForParent(): Promise<void> {
  if (!process.send || process.argv[2] !== "--resolve-token")
    throw new Error(UNAVAILABLE);
  const { createCfAuth, createCfProfileStore } =
    await import("@cloudflare/workers-auth/cf");
  const discard = () => undefined;
  const logger = {
    debug: discard,
    log: discard,
    info: discard,
    warn: discard,
    error: discard,
  };
  const prompt = async (): Promise<string> => {
    throw new Error(UNAVAILABLE);
  };
  const token = await readCfOAuthToken(
    process.cwd(),
    createCfAuth({
      logger,
      userAgent: "mons-link-cloudflare-operator",
      prompt,
      select: prompt,
      isNoDefaultValueProvidedError: () => true,
    }),
    createCfProfileStore({ logger }),
  );
  process.send({ token });
  process.disconnect?.();
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  void resolveForParent().catch(() => {
    process.exitCode = 1;
    process.disconnect?.();
  });
