/**
 * Finding the libraries of `lib/lean` trees: every top-level module name
 * (`Init`, `Std`, `Lean`, `Mathlib`, ...) with its files, and the libraries
 * it imports, read from the `directImports` of its `.ilean` files.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { libraryOf } from "../bundle/packs.ts";

/** The extension of the files that hold a module's imports. */
const ILEAN_EXTENSION = ".ilean";

/** A library found in a tree. */
export interface Library {
  readonly name: string;
  /** The tree it was found in. */
  readonly root: string;
  /** Paths relative to `root`, with `/`, sorted. */
  readonly files: readonly string[];
  /** Libraries its modules import, from `.ilean` files when there are any. */
  readonly imports: readonly string[];
}

/** The library a path relative to a tree belongs to: its first component without extensions. */
export const libraryOfPath = (relative: string): string => {
  const first = relative.split("/")[0]!;
  const dot = first.indexOf(".");
  return dot < 0 ? first : first.slice(0, dot);
};

/** Every file below a directory, relative to it with `/`. */
const walk = async (root: string): Promise<readonly string[]> =>
  (await fs.readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
    );

/** The module names an `.ilean` file's `directImports` lists, in any of the shapes Lean has written. */
export const directImports = (ilean: unknown): readonly string[] => {
  const imports =
    typeof ilean === "object" && ilean !== null
      ? (ilean as Record<string, unknown>)["directImports"]
      : undefined;
  if (!Array.isArray(imports)) return [];
  return imports.flatMap((entry: unknown) => {
    const name = Array.isArray(entry)
      ? entry[0]
      : typeof entry === "object" && entry !== null
        ? (entry as Record<string, unknown>)["module"]
        : entry;
    return typeof name === "string" ? [name] : [];
  });
};

/** The libraries that a library's `.ilean` files import, besides itself. */
const importedLibraries = async (
  root: string,
  name: string,
  files: readonly string[],
): Promise<readonly string[]> => {
  const ileans = files.filter((f) => f.endsWith(ILEAN_EXTENSION));
  const imported = await Promise.all(
    ileans.map(async (f) => {
      try {
        return directImports(JSON.parse(await fs.readFile(path.join(root, f), "utf8"))).map(
          libraryOf,
        );
      } catch {
        return [];
      }
    }),
  );
  return [...new Set(imported.flat())].filter((n) => n !== name).sort();
};

/** The libraries of the trees, with the files that have one of the extensions. */
export const scanLibraries = async (
  roots: readonly string[],
  extensions: readonly string[],
): Promise<readonly Library[]> => {
  const perRoot = await Promise.all(
    roots.map(async (root) => {
      const all = await walk(root);
      const names = [
        ...new Set(all.filter((f) => extensions.some((e) => f.endsWith(e))).map(libraryOfPath)),
      ].sort();
      return Promise.all(
        names.map(async (name) => {
          const own = all.filter((f) => libraryOfPath(f) === name);
          return {
            name,
            root,
            files: own.filter((f) => extensions.some((e) => f.endsWith(e))).sort(),
            imports: await importedLibraries(root, name, own),
          };
        }),
      );
    }),
  );
  const libraries = perRoot.flat();
  const duplicate = libraries.find((l, i) => libraries.findIndex((m) => m.name === l.name) !== i);
  if (duplicate !== undefined) {
    const roots = libraries.filter((l) => l.name === duplicate.name).map((l) => l.root);
    throw new Error(`library ${duplicate.name} is in more than one tree: ${roots.join(", ")}`);
  }
  return [...libraries].sort((a, b) => a.name.localeCompare(b.name));
};
