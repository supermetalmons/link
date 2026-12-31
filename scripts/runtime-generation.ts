import {
  mkdir,
  lstat,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import ts from "typescript";

const runtimePackage = resolve(import.meta.dirname, "../cloud/runtime");
const sharedPackage = resolve(import.meta.dirname, "../cloud/shared");
const generatedPrefix = "// Generated from src/";

export type RuntimeGenerationResult = {
  sources: number;
  outputs: number;
  changed: string[];
  missing: string[];
  orphaned: string[];
};

function inside(directory: string, file: string): boolean {
  const path = relative(directory, file);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function portable(path: string): string {
  return path.split(sep).join("/");
}

function generatedHeader(file: string): string {
  const source = file.replace(/\.(?:d\.ts|js)$/, ".ts");
  return `${generatedPrefix}${source}. Run npm run generate:runtime.`;
}

async function filesIn(
  directory: string,
  excluded: ReadonlySet<string>,
  excludedAtRoot?: ReadonlySet<string>,
): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (excluded.has(entry.name) || excludedAtRoot?.has(entry.name)) continue;
    if (entry.isDirectory()) files.push(...(await filesIn(path, excluded)));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

function reportDiagnostics(diagnostics: readonly ts.Diagnostic[]): never {
  throw new Error(
    ts.formatDiagnostics(diagnostics, {
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getCanonicalFileName: (path) => path,
      getNewLine: () => "\n",
    }),
  );
}

async function readExisting(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
}

async function compileRuntime(runtimeDirectory: string, roots: string[]) {
  const sourceDirectory = join(runtimeDirectory, "src");
  const configPath = join(runtimeDirectory, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) reportDiagnostics([config.error]);
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    runtimeDirectory,
  );
  if (parsed.errors.length) reportDiagnostics(parsed.errors);
  if (parsed.options.strict !== true || parsed.options.allowJs !== false)
    throw new Error(
      "Runtime compilation must enable strict and disable allowJs.",
    );
  const strictOptions = [
    "noImplicitAny",
    "noImplicitThis",
    "strictNullChecks",
    "strictFunctionTypes",
    "strictBindCallApply",
    "strictPropertyInitialization",
    "strictBuiltinIteratorReturn",
    "alwaysStrict",
    "useUnknownInCatchVariables",
  ] as const;
  if (
    parsed.options.noCheck === true ||
    strictOptions.some((option) => parsed.options[option] === false)
  )
    throw new Error("Runtime compilation must not disable strict checks.");
  if (parsed.options.outFile)
    throw new Error("Runtime compilation must not configure outFile.");
  if (
    parsed.options.module !== ts.ModuleKind.Node16 ||
    parsed.options.moduleResolution !== ts.ModuleResolutionKind.Node16 ||
    parsed.options.target !== ts.ScriptTarget.ES2024
  )
    throw new Error("Runtime emission requires Node16 modules and ES2024.");
  if (resolve(parsed.options.rootDir || "") !== sourceDirectory)
    throw new Error("Runtime rootDir must be src.");
  if ((await realpath(sourceDirectory)) !== sourceDirectory)
    throw new Error("Runtime source directory must not be a symlink.");

  const sourceFiles = await filesIn(sourceDirectory, new Set(["node_modules"]));
  const invalidSources = sourceFiles.filter(
    (file) =>
      /\.[cm]?[jt]sx?$/.test(file) &&
      (!file.endsWith(".ts") || file.endsWith(".d.ts")),
  );
  if (invalidSources.length)
    throw new Error(
      `Runtime sources must be authored TypeScript: ${invalidSources.join(", ")}`,
    );
  const authored = sourceFiles.filter((file) => file.endsWith(".ts"));
  const configured = new Set(parsed.fileNames.map((file) => resolve(file)));
  const omitted = authored.filter((file) => !configured.has(file));
  const outside = [...configured].filter((file) => !authored.includes(file));
  if (!authored.length || omitted.length || outside.length)
    throw new Error(
      `Runtime configuration must cover every authored source. Omitted: ${omitted.join(", ")}; outside src: ${outside.join(", ")}`,
    );

  const outDir = join(runtimeDirectory, "dist");
  const emitOptions: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: false,
    noEmitOnError: true,
    declaration: true,
    emitDeclarationOnly: false,
    outDir,
    sourceMap: false,
    inlineSourceMap: false,
    declarationMap: false,
    incremental: false,
    composite: false,
  };
  delete emitOptions.declarationDir;
  delete emitOptions.outFile;
  delete emitOptions.tsBuildInfoFile;
  const program = ts.createProgram(authored, emitOptions);
  const dependencyPaths = await Promise.all(
    program.getSourceFiles().map((file) => realpath(file.fileName)),
  );
  const generatedDependencies = dependencyPaths.filter((file) =>
    roots.some(
      (root) =>
        inside(root, file) &&
        !inside(join(root, "src"), file) &&
        !relative(root, file).split(sep).includes("node_modules"),
    ),
  );
  if (generatedDependencies.length)
    throw new Error(
      `Runtime sources must not depend on generated artifacts: ${generatedDependencies.join(", ")}`,
    );
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) reportDiagnostics(diagnostics);
  const output = new Map<string, string>();
  const emitted = program.emit(undefined, (file, contents) => {
    const path = portable(relative(outDir, file));
    output.set(path, `${generatedHeader(path)}\n${contents}`);
  });
  if (emitted.emitSkipped || emitted.diagnostics.length)
    reportDiagnostics(emitted.diagnostics);

  const expectedFiles = new Set(
    authored.flatMap((source) => {
      const path = portable(relative(sourceDirectory, source));
      return [path.replace(/\.ts$/, ".js"), path.replace(/\.ts$/, ".d.ts")];
    }),
  );
  const unexpected = [...output.keys()].filter(
    (file) => !expectedFiles.has(file),
  );
  const missing = [...expectedFiles].filter((file) => !output.has(file));
  if (unexpected.length || missing.length)
    throw new Error(
      `Runtime emission does not match authored sources. Unexpected: ${unexpected.join(", ")}; missing: ${missing.join(", ")}`,
    );

  return { authored, output };
}

async function validateArtifactPaths(
  directory: string,
  files: Iterable<string>,
): Promise<void> {
  const checked = new Set<string>();
  for (const file of files) {
    const destination = resolve(directory, file);
    if (!inside(directory, destination))
      throw new Error(`Runtime artifact is outside its directory: ${file}`);
    const segments = relative(directory, destination).split(sep);
    let current = directory;
    for (const [index, segment] of segments.entries()) {
      current = join(current, segment);
      if (checked.has(current)) continue;
      checked.add(current);
      try {
        const entry = await lstat(current);
        if (entry.isSymbolicLink())
          throw new Error(`Runtime artifact path contains a symlink: ${file}`);
        const valid =
          index === segments.length - 1 ? entry.isFile() : entry.isDirectory();
        if (!valid)
          throw new Error(
            `Runtime artifact path has an incompatible entry: ${file}`,
          );
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ))
          throw error;
      }
    }
  }
}

async function prepareOutputDirectory(
  root: string,
  directory: string,
): Promise<void> {
  let current = root;
  for (const segment of relative(root, directory).split(sep).filter(Boolean)) {
    current = join(current, segment);
    await mkdir(current, { recursive: true });
    const actual = await realpath(current);
    if (actual !== current) await rename(actual, current);
  }
}

async function legacyRuntimeOutputs(root: string): Promise<string[]> {
  const dist = join(root, "dist");
  const excludedAtRoot = new Set(["src", "dist"]);
  if (lstatSync(dist, { throwIfNoEntry: false }))
    excludedAtRoot.add(basename(await realpath(dist)));
  const files = await filesIn(
    root,
    new Set(["node_modules", ".cache", ".wrangler", ".cloudflare", ".git"]),
    excludedAtRoot,
  );
  const legacy: string[] = [];
  for (const file of files) {
    if (!/\.(?:d\.ts|js)$/.test(file)) continue;
    const name = portable(relative(root, file));
    const contents = await readExisting(file);
    if (contents?.split(/\r?\n/, 1)[0] === generatedHeader(name))
      legacy.push(name);
  }
  await validateArtifactPaths(root, legacy);
  return legacy;
}

async function planPackage(root: string, roots: string[]) {
  const { authored, output } = await compileRuntime(root, roots);
  const directory = join(root, "dist");
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink())
    throw new Error("Runtime artifact path contains a symlink: dist");
  if (existing && !existing.isDirectory())
    throw new Error("Runtime artifact path has an incompatible entry: dist");
  const existingFiles = existing ? await filesIn(directory, new Set()) : [];
  const artifacts = existingFiles.filter((file) =>
    /\.[cm]?[jt]sx?$/.test(file),
  );
  const artifactPaths = new Set(
    artifacts.map((file) => portable(relative(directory, file))),
  );
  const orphaned = [...artifactPaths].filter((file) => !output.has(file));
  await validateArtifactPaths(directory, [...output.keys(), ...orphaned]);
  for (const file of orphaned) {
    const contents = await readFile(join(directory, file), "utf8");
    if (!contents.startsWith(generatedPrefix))
      throw new Error(
        `Handwritten runtime artifact has no authored source: ${file}`,
      );
  }
  const changed: string[] = [];
  const missing: string[] = [];
  for (const [file, contents] of output) {
    const current = await readExisting(join(directory, file));
    if (current === null) missing.push(file);
    else if (current !== contents || !artifactPaths.has(file))
      changed.push(file);
  }
  const result = {
    sources: authored.length,
    outputs: output.size,
    changed,
    missing,
    orphaned,
  };
  return { root, directory, output, result };
}

export async function generateRuntime({
  runtimeDirectory,
  write = false,
}: {
  runtimeDirectory?: string;
  write?: boolean;
} = {}): Promise<RuntimeGenerationResult> {
  const runtimeRoot = await realpath(runtimeDirectory ?? runtimePackage);
  const roots = runtimeDirectory
    ? [runtimeRoot]
    : [await realpath(sharedPackage), runtimeRoot];
  const plans = await Promise.all(
    roots.map((root) => planPackage(root, roots)),
  );
  const legacy = await legacyRuntimeOutputs(runtimeRoot);
  const result: RuntimeGenerationResult = {
    sources: 0,
    outputs: 0,
    changed: [],
    missing: [],
    orphaned: legacy.map((file) =>
      runtimeDirectory
        ? file
        : portable(relative(process.cwd(), join(runtimeRoot, file))),
    ),
  };
  for (const plan of plans) {
    result.sources += plan.result.sources;
    result.outputs += plan.result.outputs;
    for (const key of ["changed", "missing", "orphaned"] as const) {
      result[key].push(
        ...plan.result[key].map((file) =>
          runtimeDirectory
            ? file
            : portable(relative(process.cwd(), join(plan.directory, file))),
        ),
      );
    }
  }
  const { changed, missing, orphaned } = result;
  if (!write && (changed.length || missing.length || orphaned.length))
    throw new Error(
      `Runtime artifacts are stale. Run npm run generate:runtime.\n${[
        ...changed.map((file) => `changed: ${file}`),
        ...missing.map((file) => `missing: ${file}`),
        ...orphaned.map((file) => `orphaned: ${file}`),
      ].join("\n")}`,
    );
  if (write) {
    for (const { root, directory, output, result } of plans) {
      for (const file of result.orphaned) await rm(join(directory, file));
      for (const file of [...result.changed, ...result.missing]) {
        const destination = join(directory, file);
        const temporary = `${destination}.${randomUUID()}.tmp`;
        await prepareOutputDirectory(root, dirname(destination));
        try {
          await writeFile(temporary, output.get(file)!, "utf8");
          await rename(temporary, destination);
        } finally {
          await rm(temporary, { force: true });
        }
      }
    }
    for (const file of legacy)
      await rm(join(runtimeRoot, file), { force: true });
  }
  return result;
}

function printResult(result: RuntimeGenerationResult, write: boolean): void {
  const changes =
    result.changed.length + result.missing.length + result.orphaned.length;
  console.error(
    `Runtime: ${result.sources} checked sources, ${result.outputs} generated artifacts${write ? `, ${changes} updated` : ", current"}.`,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--write", "--check"].includes(args[0]!))
    throw new Error("Usage: runtime-generation.ts --write|--check");
  const write = args[0] === "--write";
  printResult(await generateRuntime({ write }), write);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
