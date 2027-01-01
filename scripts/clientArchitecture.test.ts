const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const {
  existsSync,
  readFileSync,
  readdirSync,
}: typeof import("node:fs") = require("node:fs");
const {
  dirname,
  extname,
  join,
  relative,
  resolve,
  sep,
}: typeof import("node:path") = require("node:path");
const test: typeof import("node:test") = require("node:test");
const typescript: typeof import("typescript") = require("typescript");

const repositoryRoot = resolve(__dirname, "..");
const sourceRoot = resolve(repositoryRoot, "src");
const sourceExtensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
type DependencyGraphKind = "runtime-static" | "all-static" | "mixed";
type DependencyMetadata = {
  runtimeStatic: string[];
  allStatic: string[];
  dynamic: string[];
};

function collectSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (
        !entry.name.startsWith(".") &&
        entry.name !== "node_modules" &&
        entry.name !== "dist"
      )
        files.push(...collectSourceFiles(path));
    } else if (sourceExtensions.includes(extname(entry.name))) {
      files.push(path);
    }
  }
  return files.sort();
}

function isTypeOnlyImport(
  node: import("typescript").ImportDeclaration,
): boolean {
  const clause = node.importClause;
  if (!clause) {
    return false;
  }
  if (clause.isTypeOnly) {
    return true;
  }
  if (clause.name || !clause.namedBindings) {
    return false;
  }
  return (
    typescript.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((element) => element.isTypeOnly)
  );
}

function isTypeOnlyExport(
  node: import("typescript").ExportDeclaration,
): boolean {
  if (node.isTypeOnly) {
    return true;
  }
  return (
    node.exportClause !== undefined &&
    typescript.isNamedExports(node.exportClause) &&
    node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every((element) => element.isTypeOnly)
  );
}

function collectDependencyMetadata(
  path: string,
  text = readFileSync(path, "utf8"),
): DependencyMetadata {
  const source = typescript.createSourceFile(
    path,
    text,
    typescript.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx")
      ? typescript.ScriptKind.TSX
      : typescript.ScriptKind.TS,
  );
  const runtimeStatic: string[] = [];
  const allStatic: string[] = [];
  const dynamic: string[] = [];
  for (const statement of source.statements) {
    if (
      typescript.isImportDeclaration(statement) &&
      typescript.isStringLiteral(statement.moduleSpecifier)
    ) {
      allStatic.push(statement.moduleSpecifier.text);
      if (!isTypeOnlyImport(statement)) {
        runtimeStatic.push(statement.moduleSpecifier.text);
      }
    }
    if (
      typescript.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      typescript.isStringLiteral(statement.moduleSpecifier)
    ) {
      allStatic.push(statement.moduleSpecifier.text);
      if (!isTypeOnlyExport(statement)) {
        runtimeStatic.push(statement.moduleSpecifier.text);
      }
    }
  }
  function visit(node: import("typescript").Node): void {
    if (
      typescript.isImportTypeNode(node) &&
      typescript.isLiteralTypeNode(node.argument) &&
      typescript.isStringLiteralLike(node.argument.literal)
    ) {
      allStatic.push(node.argument.literal.text);
    }
    if (
      typescript.isCallExpression(node) &&
      node.expression.kind === typescript.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      typescript.isStringLiteralLike(node.arguments[0]!)
    ) {
      dynamic.push(node.arguments[0]!.text);
    }
    if (
      typescript.isCallExpression(node) &&
      typescript.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      typescript.isStringLiteralLike(node.arguments[0]!)
    ) {
      dynamic.push(node.arguments[0]!.text);
    }
    typescript.forEachChild(node, visit);
  }
  visit(source);
  return { runtimeStatic, allStatic, dynamic };
}

function isRetiredProviderDependency(specifier: string): boolean {
  return /^(?:firebase(?:[/-]|$)|@firebase\/)/.test(specifier);
}

const sourceFiles = collectSourceFiles(sourceRoot);
const dependencyMetadataByPath = new Map(
  sourceFiles.map((path) => [path, collectDependencyMetadata(path)]),
);

function dependencySpecifiers(
  path: string,
  kind: DependencyGraphKind,
): string[] {
  const metadata =
    dependencyMetadataByPath.get(path) ?? collectDependencyMetadata(path);
  if (kind === "runtime-static") {
    return metadata.runtimeStatic;
  }
  if (kind === "all-static") {
    return metadata.allStatic;
  }
  return [...metadata.allStatic, ...metadata.dynamic];
}

function resolveSourceImport(
  importer: string,
  specifier: string,
): string | undefined {
  if (!specifier.startsWith(".")) {
    return undefined;
  }
  const unresolved = resolve(dirname(importer), specifier);
  const importedExtension = extname(unresolved);
  const extensionless = sourceExtensions.includes(importedExtension)
    ? unresolved.slice(0, -importedExtension.length)
    : unresolved;
  const candidates = importedExtension
    ? [
        unresolved,
        ...sourceExtensions.map((extension) => extensionless + extension),
      ]
    : [
        unresolved,
        ...sourceExtensions.map((extension) => unresolved + extension),
        ...sourceExtensions.map((extension) =>
          join(unresolved, `index${extension}`),
        ),
      ];
  return candidates.find((candidate) => existsSync(candidate));
}

function buildGraph(
  files: string[],
  kind: DependencyGraphKind,
): Map<string, string[]> {
  const fileSet = new Set(files);
  return new Map(
    files.map((file) => [
      file,
      [
        ...new Set(
          dependencySpecifiers(file, kind)
            .map((specifier) => resolveSourceImport(file, specifier))
            .filter(
              (dependency): dependency is string =>
                dependency !== undefined && fileSet.has(dependency),
            ),
        ),
      ].sort(),
    ]),
  );
}

function stronglyConnectedComponents(graph: Map<string, string[]>): string[][] {
  let nextIndex = 0;
  const indexes = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  function visit(node: string): void {
    indexes.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const dependency of graph.get(node) ?? []) {
      if (!indexes.has(dependency)) {
        visit(dependency);
        lowLinks.set(
          node,
          Math.min(lowLinks.get(node)!, lowLinks.get(dependency)!),
        );
      } else if (onStack.has(dependency)) {
        lowLinks.set(
          node,
          Math.min(lowLinks.get(node)!, indexes.get(dependency)!),
        );
      }
    }

    if (lowLinks.get(node) !== indexes.get(node)) {
      return;
    }
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    components.push(component.sort());
  }

  for (const node of graph.keys()) {
    if (!indexes.has(node)) {
      visit(node);
    }
  }
  return components;
}

function findCyclePath(
  component: string[],
  graph: Map<string, string[]>,
): string[] {
  const members = new Set(component);
  for (const start of component) {
    const path = [start];
    const onPath = new Set(path);

    function visit(node: string): string[] | undefined {
      for (const dependency of graph.get(node) ?? []) {
        if (!members.has(dependency)) {
          continue;
        }
        if (dependency === start) {
          return [...path, start];
        }
        if (onPath.has(dependency)) {
          continue;
        }
        path.push(dependency);
        onPath.add(dependency);
        const cycle = visit(dependency);
        if (cycle) {
          return cycle;
        }
        onPath.delete(dependency);
        path.pop();
      }
      return undefined;
    }

    const cycle = visit(start);
    if (cycle) {
      return cycle;
    }
  }
  throw new Error("Strongly connected component did not contain a cycle.");
}

function displayPath(path: string): string {
  return relative(repositoryRoot, path).split(sep).join("/");
}

const mixedGraph = buildGraph(sourceFiles, "mixed");

function assertAcyclic(kind: DependencyGraphKind): void {
  const graph = kind === "mixed" ? mixedGraph : buildGraph(sourceFiles, kind);
  const cyclicComponents = stronglyConnectedComponents(graph).filter(
    (component) =>
      component.length > 1 ||
      (component.length === 1 &&
        graph.get(component[0]!)?.includes(component[0]!)),
  );
  if (cyclicComponents.length === 0) {
    assert.ok(true);
    return;
  }

  const paths = cyclicComponents
    .map((component) => findCyclePath(component, graph).map(displayPath))
    .sort((left, right) => left.join(" -> ").localeCompare(right.join(" -> ")));
  assert.fail(
    `${kind} import cycles:\n${paths.map((path) => `- ${path.join(" -> ")}`).join("\n")}`,
  );
}

test("client runtime static imports are acyclic", () => {
  assertAcyclic("runtime-static");
});

test("client static imports including type-only edges are acyclic", () => {
  assertAcyclic("all-static");
});

test("client mixed static and literal dynamic imports are acyclic", () => {
  assertAcyclic("mixed");
});

test("retired provider checks include scoped, compatibility and nested imports", () => {
  for (const specifier of [
    "@firebase/firestore",
    "firebase/compat/firestore",
    "firebase/firestore/lite",
    "@firebase/database-compat",
    "firebase/compat/database",
    "firebase/database",
    "firebase/functions",
    "firebase-admin",
    "firebase",
  ]) {
    assert.equal(isRetiredProviderDependency(specifier), true, specifier);
  }
});

test("the dependency graph distinguishes type references from runtime imports", () => {
  assert.deepEqual(
    collectDependencyMetadata(
      "example.ts",
      [
        'import type { Move } from "./types";',
        'type State = import("./state").State;',
        'export { start } from "./start";',
        "void import(`./sprites`);",
      ].join("\n"),
    ),
    {
      runtimeStatic: ["./start"],
      allStatic: ["./types", "./start", "./state"],
      dynamic: ["./sprites"],
    },
  );
});

test("game sessions and feature clients receive their dependencies from the application", () => {
  const browser = resolve(sourceRoot, "connection/connection.ts");
  const composition = resolve(sourceRoot, "connection/connectionClients.ts");
  const coordinator = resolve(sourceRoot, "connection/connectionRuntime.ts");
  const violations: string[] = [];
  for (const [file, dependencies] of mixedGraph) {
    const feature = /[/\\]connection[/\\][^/\\]+Client\.ts$/.test(file);
    if (!feature && !file.startsWith(resolve(sourceRoot, "game") + sep))
      continue;
    for (const dependency of dependencies) {
      if (
        dependency === browser ||
        dependency === composition ||
        dependency === coordinator
      )
        violations.push(displayPath(file) + " -> " + displayPath(dependency));
    }
  }
  assert.deepEqual(violations, []);
});

test("game logic and UI controls keep their view boundaries", () => {
  const connection = "connection/connection.ts";
  const board = "game/board.ts";
  const controller = "game/gameController.ts";
  const controls = "ui/BottomControls.tsx";
  const menu = "ui/MainMenu.tsx";
  const card = "ui/ShinyCard.tsx";
  const topRightPort = "ui/controls/topRightControlsPort.ts";
  const forbidden: Record<string, string[]> = {
    "content/problems.ts": [controller],
    [controls]: [board, menu, "ui/BoardComponent.tsx"],
    "ui/BoardComponent.tsx": [controls],
    [menu]: [
      connection,
      controls,
      card,
      "ui/TopRightControls.tsx",
      "ui/InventoryModal.tsx",
      "ui/InfoPopover.tsx",
      "ui/TopRightPopoverBase.tsx",
    ],
    "ui/InventoryModal.tsx": [card],
    "ui/Leaderboard.tsx": [card],
    [card]: [connection, board],
    "ui/island/IslandView.tsx": ["ui/identity/ProfileSignInView.tsx"],
    "ui/TopRightControls.tsx": [menu, connection, board, controller],
    "ui/controls/useTopRightPopover.ts": [menu, connection, board, controller],
    "utils/playerMetadata.ts": [connection, board, controller],
  };
  const sourcePath = (path: string) =>
    relative(sourceRoot, path).split(sep).join("/");
  const paths = new Set(Array.from(mixedGraph.keys(), sourcePath));
  for (const path of [
    ...Object.keys(forbidden),
    ...Object.values(forbidden).flat(),
    topRightPort,
  ]) {
    assert.ok(paths.has(path), `Missing view boundary module src/${path}`);
  }
  const violations: string[] = [];
  for (const [file, dependencies] of mixedGraph) {
    const from = sourcePath(file);
    for (const to of dependencies.map(sourcePath)) {
      if (
        (from.startsWith("game/") && /^ui\/.*\.[jt]sx$/.test(to)) ||
        forbidden[from]?.includes(to)
      )
        violations.push(`${from} -> ${to}`);
    }
  }
  assert.deepEqual(violations, []);
  assert.deepEqual(
    dependencySpecifiers(resolve(sourceRoot, topRightPort), "mixed"),
    [],
  );
});

test("imports across the portable package boundaries use public subpaths", () => {
  const roots = ["cloud/shared", "cloud/runtime"].map(
    (name) => resolve(repositoryRoot, name) + sep,
  );
  for (const area of [
    "src",
    "cloud/shared/src",
    "cloud/runtime/src",
    "cloud/workers/api",
    "cloud/tests",
    "cloud/admin",
    "scripts",
    "test",
  ]) {
    for (const path of collectSourceFiles(resolve(repositoryRoot, area))) {
      for (const specifier of dependencySpecifiers(path, "mixed")) {
        const context = `${displayPath(path)} imports ${specifier}`;
        if (area === "cloud/shared/src")
          assert.match(specifier, /^\.\//, context);
        if (area === "src")
          assert.doesNotMatch(specifier, /^@mons\/runtime(?:\/|$)/, context);
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(path), specifier);
        for (const root of roots) {
          if (target.startsWith(root))
            assert.ok(path.startsWith(root), context);
        }
      }
    }
  }
});

test("application and operator runtimes have no retired provider dependencies or endpoints", () => {
  const roots = [
    "src",
    "cloud/runtime",
    "cloud/shared",
    "cloud/workers/api/src",
    "cloud/admin",
    "scripts",
  ];
  const files = roots
    .flatMap((root) => collectSourceFiles(resolve(repositoryRoot, root)))
    .filter((path) => !/\.test\.[cm]?[jt]sx?$/.test(path));
  for (const path of files) {
    const retired = dependencySpecifiers(path, "mixed").filter(
      isRetiredProviderDependency,
    );
    assert.deepEqual(retired, [], displayPath(path));
    assert.doesNotMatch(
      readFileSync(path, "utf8"),
      /https?:\/\/[^\s"'`]*(?:firebaseio\.com|firebasedatabase\.app|firestore\.googleapis\.com|identitytoolkit\.googleapis\.com|securetoken\.google\.com|oauth2\.googleapis\.com)/,
      displayPath(path),
    );
  }
  const lock = JSON.parse(
    readFileSync(resolve(repositoryRoot, "package-lock.json"), "utf8"),
  ) as {
    packages?: Record<string, unknown>;
  };
  assert.deepEqual(
    Object.keys(lock.packages || {}).filter((path) =>
      /node_modules\/(?:firebase(?:[/-]|$)|@firebase\/)/.test(path),
    ),
    [],
  );
});
