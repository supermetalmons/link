import { posix } from "node:path";

export function modulePath(file: string) {
  return posix.normalize(file.replaceAll("\\", "/"));
}

export function createComponentResolver(
  repository: string,
  replacements: Record<string, string[]>,
) {
  const root = modulePath(repository);
  const source = posix.join(root, "src/");
  const modules = new Map<string, string>();
  for (const [file, names] of Object.entries(replacements)) {
    const fixture = posix.join(root, "test/fixtures", file);
    for (const name of names) modules.set(posix.join(source, name), fixture);
  }
  return (id: string, importer?: string) => {
    if (!importer || !id.startsWith(".")) return;
    const from = modulePath(importer);
    if (!from.startsWith(source)) return;
    const target = posix.join(posix.dirname(from), id).replace(/\.tsx?$/, "");
    return modules.get(target);
  };
}
