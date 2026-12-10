import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { readBuildOutput } from "@cloudflare/build-output-utils";
import { loadAndParseConfig } from "@cloudflare/config";
import {
  createBuildEnvironment,
  createCliEnvironment,
  DeployError,
  readTokenFile,
  runCommand,
  type CommandRuntime,
  type ProcessEnvironment,
} from "./runtime.ts";

export const VERSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ACCOUNT_ID = /^[a-f0-9]{32}$/i;
const OUTPUT_DIRECTORY = ".cloudflare/output/v1";

type ReleaseIdentity = { accountId: string; workerName: string };
type PreparationReceipt = ReleaseIdentity & {
  schemaVersion: 1;
  artifactSha256: string;
};
type ReleaseOperation =
  "dry-run" | "upload" | "promote" | "upload-promote" | "triggers";
export type ReleaseOptions = {
  operation: ReleaseOperation;
  prebuilt?: boolean;
  versionId?: string;
  tokenFile?: string;
};
export type ReleaseRuntimeDependencies = CommandRuntime & {
  repoRoot: string;
  projectRoot: string;
  nodeVersion: string;
  processEnv: ProcessEnvironment;
  now: () => number;
  npmExecutable: string;
  cfExecutable: string;
  buildScript: string;
  logPrefix: string;
  exists: (path: string) => boolean;
  readFile: (path: string, encoding: "utf8") => string;
  readIdentity: () => Promise<ReleaseIdentity>;
  resolveToken: () => Promise<string>;
  createStage: () => string;
  copyArtifacts: (sourceRoot: string, stage: string) => void;
  validateArtifacts: (
    stage: string,
    identity: ReleaseIdentity,
  ) => Promise<void>;
  digestArtifacts: (stage: string) => string;
  readReceipt: (projectRoot: string) => unknown;
  writeReceipt: (projectRoot: string, receipt: PreparationReceipt) => void;
  prepareMetadata: (path: string) => void;
  removeStage: (path: string) => void;
  log: (message: string) => void;
};

function digestArtifacts(root: string): string {
  const hash = createHash("sha256");
  const visit = (path: string, relativePath: string) => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      hash.update(`directory\0${relativePath}\0`);
      for (const name of readdirSync(path).sort())
        visit(resolve(path, name), `${relativePath}/${name}`);
    } else if (stat.isFile()) {
      const contents = readFileSync(path);
      hash.update(`file\0${relativePath}\0${contents.length}\0`);
      hash.update(contents);
    } else
      throw new DeployError(
        "Release artifacts must contain only files and directories.",
      );
  };
  visit(resolve(root, OUTPUT_DIRECTORY), "");
  return hash.digest("hex");
}

function requirePreparation(
  receipt: unknown,
  expected: PreparationReceipt,
): void {
  if (
    !receipt ||
    typeof receipt !== "object" ||
    Object.entries(expected).some(
      ([key, value]) => (receipt as Record<string, unknown>)[key] !== value,
    )
  )
    throw new DeployError(
      "Build Output has no matching isolated release preparation. Run the deployment dry-run without --prebuilt first.",
    );
}

export async function validateReleaseArtifacts(
  root: string,
  identity: ReleaseIdentity,
): Promise<void> {
  const output = await readBuildOutput(root);
  if (
    output.rootConfig.settings?.accountId !== identity.accountId ||
    output.rootConfig.buildContext.isPreview ||
    ![undefined, "production"].includes(output.rootConfig.buildContext.mode) ||
    output.workers.default.config.name !== identity.workerName ||
    Object.keys(output.workers).length !== 1 ||
    output.containers.length !== 0
  )
    throw new DeployError(
      "Build Output does not match the tracked production Worker and account.",
    );
}

export function createReleaseRuntime(
  target: "frontend" | "api",
): ReleaseRuntimeDependencies {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const projectRoot =
    target === "api" ? resolve(repoRoot, "cloud/workers/api") : repoRoot;
  const workerName = target === "api" ? "mons-link-api" : "mons-link";
  return {
    repoRoot,
    projectRoot,
    nodeVersion: process.versions.node,
    processEnv: process.env,
    now: Date.now,
    npmExecutable: process.platform === "win32" ? "npm.cmd" : "npm",
    cfExecutable: resolve(
      repoRoot,
      "node_modules/.bin",
      process.platform === "win32" ? "cf.cmd" : "cf",
    ),
    buildScript: target === "api" ? "build:api" : "build",
    logPrefix: target === "api" ? "deploy:api" : "deploy",
    spawn: spawnSync,
    exists: existsSync,
    readFile: readFileSync,
    async readIdentity() {
      const { config } = await loadAndParseConfig(
        resolve(projectRoot, "cloudflare.config.ts"),
        {
          isPreview: false,
          mode: "production",
        },
      );
      if (
        !config.accountId ||
        !ACCOUNT_ID.test(config.accountId) ||
        config.worker?.name !== workerName
      )
        throw new DeployError("Invalid tracked Cloudflare release identity.");
      return { accountId: config.accountId, workerName };
    },
    async resolveToken() {
      const { resolveCloudflareToken } = await import("./auth.ts");
      return resolveCloudflareToken({ cwd: projectRoot });
    },
    createStage: () =>
      mkdtempSync(resolve(tmpdir(), "mons-cloudflare-release-")),
    copyArtifacts(sourceRoot, stage) {
      const destination = resolve(stage, OUTPUT_DIRECTORY);
      mkdirSync(resolve(destination, ".."), { mode: 0o700, recursive: true });
      cpSync(resolve(sourceRoot, OUTPUT_DIRECTORY), destination, {
        recursive: true,
      });
    },
    validateArtifacts: validateReleaseArtifacts,
    digestArtifacts,
    readReceipt(projectRoot) {
      try {
        return JSON.parse(
          readFileSync(
            resolve(projectRoot, ".cloudflare/release.json"),
            "utf8",
          ),
        ) as unknown;
      } catch {
        return undefined;
      }
    },
    writeReceipt(projectRoot, receipt) {
      const directory = resolve(projectRoot, ".cloudflare");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = resolve(directory, `release-${randomUUID()}.json`);
      try {
        writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, {
          mode: 0o600,
          flag: "wx",
        });
        renameSync(temporary, resolve(directory, "release.json"));
      } finally {
        rmSync(temporary, { force: true });
      }
    },
    prepareMetadata: (path) =>
      writeFileSync(path, "", { mode: 0o600, flag: "wx" }),
    removeStage: (path) => rmSync(path, { recursive: true, force: true }),
    log: console.log,
  };
}

export function readUploadedVersionId(
  path: string,
  workerName: string,
  readFile: ReleaseRuntimeDependencies["readFile"],
): string {
  let contents: string;
  try {
    contents = readFile(path, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new DeployError(
      `Unable to read the uploaded version metadata: ${detail}`,
    );
  }
  for (const line of contents.trim().split(/\r?\n/).reverse()) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      !entry ||
      typeof entry !== "object" ||
      !("type" in entry) ||
      entry.type !== "version-upload"
    )
      continue;
    const upload = entry as Record<string, unknown>;
    if (
      upload.version === 1 &&
      upload.worker_name === workerName &&
      upload.worker_name_overridden !== true &&
      typeof upload.version_id === "string" &&
      VERSION_ID.test(upload.version_id)
    )
      return upload.version_id;
    break;
  }
  throw new DeployError(
    "Cloudflare CLI did not report a valid uploaded version for the expected Worker.",
  );
}

function validateRuntime(dependencies: ReleaseRuntimeDependencies): void {
  const [major, minor] = dependencies.nodeVersion.split(".").map(Number);
  if (
    minor === undefined ||
    !Number.isInteger(minor) ||
    !((major === 24 && minor >= 22) || (major === 26 && minor >= 12))
  )
    throw new DeployError(
      `Node ^24.22.0 || ^26.12.0 is required; current version is ${dependencies.nodeVersion}.`,
    );
  if (!dependencies.exists(dependencies.cfExecutable))
    throw new DeployError(
      "Pinned Cloudflare CLI binary not found. Run npm install first.",
    );
}

export async function executeRelease(
  options: ReleaseOptions,
  dependencies: ReleaseRuntimeDependencies,
): Promise<void> {
  validateRuntime(dependencies);
  if (
    options.operation === "promote" &&
    (!options.versionId || !VERSION_ID.test(options.versionId))
  )
    throw new DeployError(
      "Promotion requires an explicit --version-id Worker UUID.",
      2,
    );
  const identity = await dependencies.readIdentity();
  const log = (message: string) =>
    dependencies.log(`[${dependencies.logPrefix}] ${message}`);
  const needsArtifacts = options.operation !== "promote";
  if (needsArtifacts && !options.prebuilt) {
    log(
      `Build: npm run ${dependencies.buildScript} (isolated production environment)`,
    );
    runCommand(
      dependencies.npmExecutable,
      ["run", dependencies.buildScript],
      dependencies.repoRoot,
      createBuildEnvironment(dependencies.processEnv, dependencies.now),
      "Production build",
      dependencies,
    );
  }
  const stage = dependencies.createStage();
  try {
    const run = (args: string[], environment: ProcessEnvironment) => {
      log(`Cloudflare CLI: ${args.slice(0, 3).join(" ")}`);
      runCommand(
        dependencies.cfExecutable,
        args,
        stage,
        environment,
        "Cloudflare CLI",
        dependencies,
      );
    };
    if (needsArtifacts) {
      dependencies.copyArtifacts(dependencies.projectRoot, stage);
      await dependencies.validateArtifacts(stage, identity);
      const receipt: PreparationReceipt = {
        schemaVersion: 1,
        ...identity,
        artifactSha256: dependencies.digestArtifacts(stage),
      };
      if (options.prebuilt)
        requirePreparation(
          dependencies.readReceipt(dependencies.projectRoot),
          receipt,
        );
      if (!options.prebuilt || options.operation === "dry-run") {
        run(
          [
            "workers",
            "versions",
            "create",
            "--prebuilt",
            "--worker",
            identity.workerName,
            "--dry-run",
          ],
          createCliEnvironment(dependencies.processEnv, identity.accountId),
        );
        if (!options.prebuilt)
          dependencies.writeReceipt(dependencies.projectRoot, receipt);
      }
    }
    if (options.operation === "dry-run") return;
    const token = options.tokenFile
      ? readTokenFile(options.tokenFile, dependencies.readFile)
      : await dependencies.resolveToken();
    if (token !== undefined && (!token.trim() || /[\r\n]/.test(token)))
      throw new DeployError(
        "Cloudflare authentication did not supply a valid bearer token.",
      );
    const environment = createCliEnvironment(
      dependencies.processEnv,
      identity.accountId,
      token,
    );
    if (options.operation === "triggers") {
      run(
        [
          "workers",
          "triggers",
          "deploy",
          "--prebuilt",
          "--worker",
          identity.workerName,
        ],
        environment,
      );
      return;
    }
    let versionId = options.versionId;
    if (options.operation !== "promote") {
      const metadata = resolve(stage, "upload.jsonl");
      dependencies.prepareMetadata(metadata);
      run(
        [
          "workers",
          "versions",
          "create",
          "--prebuilt",
          "--worker",
          identity.workerName,
        ],
        {
          ...environment,
          WRANGLER_OUTPUT_FILE_PATH: metadata,
        },
      );
      versionId = readUploadedVersionId(
        metadata,
        identity.workerName,
        dependencies.readFile,
      );
      log(`Version: ${versionId} (new)`);
    }
    if (
      options.operation === "promote" ||
      options.operation === "upload-promote"
    ) {
      log(`Version: ${versionId}`);
      run(
        [
          "workers",
          "deployments",
          "create",
          "--worker",
          identity.workerName,
          "--strategy",
          "percentage",
          "--versions",
          JSON.stringify([{ version_id: versionId, percentage: 100 }]),
        ],
        environment,
      );
    }
  } finally {
    dependencies.removeStage(stage);
  }
}
