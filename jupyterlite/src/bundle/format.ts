/**
 * The bundle manifest and the pack index, as the packer writes them and the
 * worker reads them.
 *
 * Every file is stored as one or more parts, so that no file a static host
 * serves exceeds its size limit.  A part's SHA-256 covers its stored bytes;
 * the parts concatenated are the file, compressed when its encoding says so.
 *
 * - The manifest (`leanpyter-bundle.json`) names the Lean build, the
 *   Emscripten entry module, the WebAssembly binary, and the pack index, and
 *   lists every file with the SHA-256 of its decoded content.
 * - The pack index lists one pack per top-level library (`Init`, `Std`,
 *   `Lean`, ...): the libraries it needs, its parts, and the offset, size, and
 *   SHA-256 of each `.olean` file in its decoded content.
 *
 * Paths are relative URLs: to the manifest for bundle files, and to the
 * index for pack parts.  Pack file paths are relative to the search path.
 */
import {
  optional,
  readCount,
  readObject,
  readObjects,
  readString,
  readStrings,
  type JsonObject,
} from "../json.ts";

/** The manifest's file name in the bundle directory. */
export const MANIFEST_NAME = "leanpyter-bundle.json";

/** The format version of the manifest and the index this code reads and writes. */
export const FORMAT_VERSION = 1;

/** How a file's parts encode its content. */
export const ENCODINGS = ["identity", "gzip"] as const;

/** How a file's parts encode its content. */
export type Encoding = (typeof ENCODINGS)[number];

/** A lowercase hex SHA-256 digest. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** URL schemes and other prefixes that make a path not relative. */
const NON_RELATIVE_PATTERN = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/|\\)/;

/** One stored part of a file. */
export interface Part {
  readonly path: string;
  /** Stored bytes. */
  readonly size: number;
  /** SHA-256 of the stored bytes. */
  readonly sha256: string;
}

/** A file stored as parts. */
export interface StoredFile {
  readonly encoding: Encoding;
  /** Decoded bytes. */
  readonly size: number;
  readonly parts: readonly Part[];
}

/** A file of the bundle, with the SHA-256 of its decoded content. */
export interface BundleFile extends StoredFile {
  readonly sha256: string;
}

/** The Lean build that the runtime and the `.olean` files come from. */
export interface LeanBuild {
  readonly version: string;
  readonly githash: string;
}

/** The bundle manifest. */
export interface Manifest {
  readonly format: typeof FORMAT_VERSION;
  readonly lean: LeanBuild;
  /** The Emscripten ES module whose default export creates the runtime. */
  readonly entry: string;
  /** The WebAssembly binary, given to the runtime as `wasmBinary`. */
  readonly wasm: string;
  /** The pack index, if the bundle has packs. */
  readonly packIndex?: string;
  readonly files: Readonly<Record<string, BundleFile>>;
}

/** An `.olean` file within a pack's decoded content. */
export interface PackFile {
  /** Path below the search path, e.g. `Init/Prelude.olean`. */
  readonly path: string;
  readonly offset: number;
  readonly size: number;
  readonly sha256: string;
}

/** The files of one top-level library. */
export interface Pack extends StoredFile {
  /** Libraries whose modules this one imports. */
  readonly requires: readonly string[];
  readonly files: readonly PackFile[];
}

/** The pack index. */
export interface PackIndex {
  readonly format: typeof FORMAT_VERSION;
  readonly lean: LeanBuild;
  readonly packs: Readonly<Record<string, Pack>>;
}

/** Throws a validation error about `what`. */
const reject = (what: string, problem: string): never => {
  throw new Error(`${what}: ${problem}`);
};

/** A path that must be relative and stay below its base. */
export const readRelativePath = (o: JsonObject, key: string, what: string): string => {
  const path = readString(o, key, what);
  const escapes = path.split("/").some((segment) => segment === ".." || segment === "");
  return path === "" || NON_RELATIVE_PATTERN.test(path) || escapes
    ? reject(what, `'${key}' must be a relative path below its directory, got '${path}'`)
    : path;
};

/** A SHA-256 field. */
const readSha256 = (o: JsonObject, key: string, what: string): string => {
  const value = readString(o, key, what);
  return SHA256_PATTERN.test(value) ? value : reject(what, `'${key}' must be a hex SHA-256`);
};

/** The format field, which must be the version this code reads. */
const readFormat = (o: JsonObject, what: string): typeof FORMAT_VERSION =>
  o["format"] === FORMAT_VERSION
    ? FORMAT_VERSION
    : reject(
        what,
        `unsupported format ${String(o["format"])}; this kernel reads format ${FORMAT_VERSION}`,
      );

/** The Lean build field. */
const readLean = (o: JsonObject, what: string): LeanBuild => {
  const lean = readObject(o, "lean", what);
  return { version: readString(lean, "version", what), githash: readString(lean, "githash", what) };
};

/** One part. */
const readPart = (o: JsonObject, what: string): Part => ({
  path: readRelativePath(o, "path", what),
  size: readCount(o, "size", what),
  sha256: readSha256(o, "sha256", what),
});

/** The encoding field. */
const readEncoding = (o: JsonObject, what: string): Encoding => {
  const value = readString(o, "encoding", what);
  return (ENCODINGS as readonly string[]).includes(value)
    ? (value as Encoding)
    : reject(what, `unknown encoding '${value}'`);
};

/** The fields of a file stored as parts. */
const readStored = (o: JsonObject, what: string): StoredFile => {
  const encoding = readEncoding(o, what);
  const size = readCount(o, "size", what);
  const parts = readObjects(o, "parts", what).map((p, i) => readPart(p, `${what}, part ${i}`));
  const stored = parts.reduce((sum, p) => sum + p.size, 0);
  if (parts.length === 0 && size > 0) reject(what, "has no parts");
  if (encoding === "identity" && stored !== size) {
    reject(what, `parts hold ${stored} bytes but the file has ${size}`);
  }
  return { encoding, size, parts };
};

/** A file of the bundle. */
const readBundleFile = (o: JsonObject, what: string): BundleFile => ({
  ...readStored(o, what),
  sha256: readSha256(o, "sha256", what),
});

/** A file that the manifest names, which must be listed. */
const listed = (files: Readonly<Record<string, BundleFile>>, name: string, role: string): string =>
  Object.hasOwn(files, name) ? name : reject(MANIFEST_NAME, `${role} '${name}' is not in 'files'`);

/** Reads and checks a manifest. */
export const parseManifest = (o: JsonObject): Manifest => {
  const what = MANIFEST_NAME;
  const format = readFormat(o, what);
  const filesObject = readObject(o, "files", what);
  const files = Object.fromEntries(
    Object.keys(filesObject).map((name) => {
      readRelativePath({ name }, "name", `${what}, files`);
      return [
        name,
        readBundleFile(readObject(filesObject, name, `${what}, files`), `${what}, file '${name}'`),
      ];
    }),
  );
  const entry = listed(files, readRelativePath(o, "entry", what), "entry");
  const entryFile = files[entry]!;
  if (
    entryFile.encoding !== "identity" ||
    entryFile.parts.length !== 1 ||
    entryFile.parts[0]!.path !== entry
  ) {
    reject(
      what,
      `entry '${entry}' must be one unencoded part at its own path, as it is imported by URL`,
    );
  }
  const packIndex = optional(o, "packIndex", what, readRelativePath);
  if (packIndex !== undefined) listed(files, packIndex, "packIndex");
  return {
    format,
    lean: readLean(o, what),
    entry,
    wasm: listed(files, readRelativePath(o, "wasm", what), "wasm"),
    ...(packIndex === undefined ? {} : { packIndex }),
    files,
  };
};

/** Checks that a pack's files lie in order within its content, without overlapping. */
const checkLayout = (files: readonly PackFile[], size: number, what: string): void => {
  files.reduce((end, f) => {
    if (f.offset < end) reject(what, `file '${f.path}' overlaps the file before it`);
    if (f.offset + f.size > size) reject(what, `file '${f.path}' ends after the pack`);
    return f.offset + f.size;
  }, 0);
};

/** One pack. */
const readPack = (o: JsonObject, what: string): Pack => {
  const stored = readStored(o, what);
  const files = readObjects(o, "files", what).map((f, i) => ({
    path: readRelativePath(f, "path", `${what}, file ${i}`),
    offset: readCount(f, "offset", `${what}, file ${i}`),
    size: readCount(f, "size", `${what}, file ${i}`),
    sha256: readSha256(f, "sha256", `${what}, file ${i}`),
  }));
  checkLayout(files, stored.size, what);
  return { ...stored, requires: readStrings(o, "requires", what), files };
};

/** Reads and checks a pack index. */
export const parsePackIndex = (o: JsonObject, what: string = "pack index"): PackIndex => {
  const packsObject = readObject(o, "packs", what);
  return {
    format: readFormat(o, what),
    lean: readLean(o, what),
    packs: Object.fromEntries(
      Object.keys(packsObject).map((name) => [
        name,
        readPack(readObject(packsObject, name, what), `${what}, pack '${name}'`),
      ]),
    ),
  };
};

/** Stored bytes of a file, the amount downloaded to load it. */
export const storedSize = (file: StoredFile): number =>
  file.parts.reduce((sum, p) => sum + p.size, 0);

/** Libraries ordered so far, and those already visited. */
interface Visit {
  readonly order: readonly string[];
  readonly seen: ReadonlySet<string>;
}

/**
 * The libraries to load for `names`: each with the libraries it requires,
 * transitively, in an order where requirements come first.  Names without a
 * pack are left out; cycles are cut where they close.
 */
export const withRequirements = (
  packs: Readonly<Record<string, Pick<Pack, "requires">>>,
  names: readonly string[],
): readonly string[] => {
  const visit = (state: Visit, name: string): Visit => {
    if (state.seen.has(name) || !Object.hasOwn(packs, name)) return state;
    const after = packs[name]!.requires.reduce(visit, {
      order: state.order,
      seen: new Set([...state.seen, name]),
    });
    return { order: [...after.order, name], seen: after.seen };
  };
  return names.reduce(visit, { order: [], seen: new Set<string>() }).order;
};
