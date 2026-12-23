/** Unpacking a pack's decoded content into the runtime's file system. */
import type { Pack, PackFile } from "./format.ts";
import { sha256 } from "./sha256.ts";

/** The part of Emscripten's `FS` that unpacking uses. */
export interface PackFileSystem {
  mkdirTree(path: string): void;
  writeFile(path: string, data: Uint8Array, options?: { readonly canOwn?: boolean }): void;
}

/** The directory of a path, or `""` for a file at the top. */
export const dirname = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0));

/** Joins a search path and a relative path. */
export const joinPath = (root: string, path: string): string =>
  `${root.replace(/\/+$/, "")}/${path}`;

/** A file's bytes within the pack's content, without copying. */
export const fileBytes = (
  content: Uint8Array<ArrayBuffer>,
  file: PackFile,
): Uint8Array<ArrayBuffer> => content.subarray(file.offset, file.offset + file.size);

/** Checks every file of a pack against its SHA-256, naming the first that differs. */
export const verifyPackFiles = async (
  name: string,
  pack: Pack,
  content: Uint8Array<ArrayBuffer>,
): Promise<void> => {
  for (const file of pack.files) {
    const actual = await sha256(fileBytes(content, file));
    if (actual !== file.sha256) {
      throw new Error(
        `integrity check failed for ${file.path} in pack ${name}: expected SHA-256 ${file.sha256}, got ${actual}`,
      );
    }
  }
};

/**
 * Writes a pack's files below `root`.  The files share the content's buffer
 * (`canOwn`), so unpacking copies nothing.  Runs synchronously, so a request
 * never sees part of a library.
 */
export const writePack = (
  fs: PackFileSystem,
  root: string,
  pack: Pack,
  content: Uint8Array<ArrayBuffer>,
): void => {
  const dirs = new Set(pack.files.map((f) => dirname(joinPath(root, f.path))));
  dirs.forEach((dir) => fs.mkdirTree(dir));
  pack.files.forEach((file) =>
    fs.writeFile(joinPath(root, file.path), fileBytes(content, file), { canOwn: true }),
  );
};

/** The top-level library of a module name, e.g. `Lean` for `Lean.Elab`, without `«»`. */
export const libraryOf = (moduleName: string): string => {
  const match = /^\s*(?:«([^»]*)»|([^.«\s]+))/.exec(moduleName);
  return match?.[1] ?? match?.[2] ?? moduleName.trim();
};
