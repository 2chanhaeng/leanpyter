/**
 * Building a bundle directory: the runtime's files, a pack per library of
 * the `lib/lean` trees, the pack index, and the manifest that lists them.
 *
 * ```
 * <out>/leanpyter-bundle.json
 * <out>/leanpyter.mjs                  entry module, one part
 * <out>/leanpyter.wasm.000, .001, ...  WebAssembly binary in parts
 * <out>/packs/index.json
 * <out>/packs/Init-000.bin, ...        pack parts
 * ```
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  FORMAT_VERSION,
  MANIFEST_NAME,
  parseManifest,
  parsePackIndex,
  type BundleFile,
  type LeanBuild,
  type Manifest,
  type Pack,
  type PackFile,
  type PackIndex,
} from "../bundle/format.ts";
import { parseOleanHeader } from "./olean.ts";
import { scanLibraries, type Library } from "./scan.ts";
import { fileChunks, sha256Hex, storeFile, urlSegment } from "./store.ts";

/**
 * The extensions packed by default: every file Lean reads when a cell, which
 * is not a `module`, imports a module.  Lean then reads the `.olean.server`
 * and `.olean.private` parts of every module of the module system, and the IR
 * in `.ir.sig` and `.ir`, without which `#eval` cannot compile code that uses
 * the library's specializations.  `.ilean` files are only read here, for the
 * imports between libraries.
 */
export const DEFAULT_EXTENSIONS = [
  ".olean",
  ".olean.server",
  ".olean.private",
  ".ir.sig",
  ".ir",
] as const;

/** The directory of the packs in a bundle. */
export const PACKS_DIR = "packs";

/** The pack index's name in its directory. */
export const INDEX_NAME = "index.json";

/** How to pack libraries. */
export interface PackOptions {
  /** `lib/lean` trees. */
  readonly libs: readonly string[];
  /** Where parts and the index go. */
  readonly out: string;
  readonly partSize: number;
  readonly gzip: boolean;
  readonly extensions: readonly string[];
  /** Libraries to pack; all when empty. */
  readonly only: readonly string[];
  /** Requirements added to those found in `.ilean` files. */
  readonly requires: Readonly<Record<string, readonly string[]>>;
  /**
   * Libraries packed elsewhere, as those of the bundle these packs are added
   * to: a requirement on one is kept, though no pack of it is written here.
   */
  readonly external?: readonly string[];
  readonly log: (text: string) => void;
}

/** The Lean build of `.olean` files, which must all agree. */
const leanBuildOf = async (libraries: readonly Library[]): Promise<LeanBuild | undefined> => {
  const builds = new Map<string, string>();
  for (const library of libraries) {
    for (const file of library.files.filter((f) => f.endsWith(".olean"))) {
      const handle = await fs.open(path.join(library.root, file));
      try {
        const { buffer } = await handle.read(new Uint8Array(96), 0, 96, 0);
        const header = parseOleanHeader(buffer, file);
        const key = JSON.stringify({ version: header.leanVersion, githash: header.githash });
        if (!builds.has(key)) builds.set(key, `${library.name}: ${file}`);
      } finally {
        await handle.close();
      }
    }
  }
  if (builds.size > 1) {
    const listing = [...builds].map(([key, where]) => `${key} (e.g. ${where})`).join("; ");
    throw new Error(`the .olean files come from different Lean builds: ${listing}`);
  }
  const [only] = [...builds.keys()];
  return only === undefined ? undefined : (JSON.parse(only) as LeanBuild);
};

/** The bytes of a library's files in order, recording where each one lies. */
async function* packContent(library: Library, files: PackFile[]): AsyncGenerator<Uint8Array> {
  let offset = 0;
  for (const file of library.files) {
    const bytes = await fs.readFile(path.join(library.root, file));
    files.push({ path: file, offset, size: bytes.length, sha256: sha256Hex(bytes) });
    offset += bytes.length;
    yield bytes;
  }
}

/** Writes one library's pack. */
const writePack = async (
  library: Library,
  requires: readonly string[],
  options: PackOptions,
): Promise<Pack> => {
  const files: PackFile[] = [];
  const stored = await storeFile(packContent(library, files), {
    dir: options.out,
    partPath: (i) => `${urlSegment(library.name)}-${String(i).padStart(3, "0")}.bin`,
    partSize: options.partSize,
    gzip: options.gzip,
  });
  const { sha256: _, ...pack } = stored;
  return { ...pack, requires, files };
};

/** Packs the libraries of `lib/lean` trees into `options.out` and writes the index. */
export const writePacks = async (
  options: PackOptions,
  override?: Partial<LeanBuild>,
): Promise<PackIndex> => {
  const found = await scanLibraries(options.libs, options.extensions);
  const unknown = options.only.filter((name) => !found.some((l) => l.name === name));
  if (unknown.length > 0)
    throw new Error(`no files for ${unknown.join(", ")} in ${options.libs.join(", ")}`);
  const libraries =
    options.only.length === 0 ? found : found.filter((l) => options.only.includes(l.name));
  const names = new Set(libraries.map((l) => l.name));
  const known = new Set([...names, ...(options.external ?? [])]);
  const fromHeaders = await leanBuildOf(libraries);
  const lean = {
    version: override?.version ?? fromHeaders?.version,
    githash: override?.githash ?? fromHeaders?.githash,
  };
  if (
    fromHeaders !== undefined &&
    (lean.version !== fromHeaders.version || lean.githash !== fromHeaders.githash)
  ) {
    throw new Error(
      `the .olean files are from Lean ${fromHeaders.version} (${fromHeaders.githash}), ` +
        `not ${lean.version} (${lean.githash})`,
    );
  }
  if (lean.version === undefined || lean.githash === undefined) {
    throw new Error(
      "no .olean files to read the Lean build from; give --lean-version and --githash",
    );
  }
  await fs.mkdir(options.out, { recursive: true });
  const packs: Record<string, Pack> = {};
  for (const library of libraries) {
    const wanted = [
      ...new Set([...library.imports, ...(options.requires[library.name] ?? [])]),
    ].sort();
    const absent = wanted.filter((n) => !known.has(n));
    if (absent.length > 0)
      options.log(`${library.name} imports ${absent.join(", ")}, which is not packed`);
    packs[library.name] = await writePack(
      library,
      wanted.filter((n) => known.has(n)),
      options,
    );
    options.log(
      `packed ${library.name}: ${library.files.length} files in ${packs[library.name]!.parts.length} parts`,
    );
  }
  const index: PackIndex = {
    format: FORMAT_VERSION,
    lean: { version: lean.version, githash: lean.githash },
    packs,
  };
  parsePackIndex(JSON.parse(JSON.stringify(index)));
  await fs.writeFile(path.join(options.out, INDEX_NAME), `${JSON.stringify(index, null, 1)}\n`);
  return index;
};

/** How to build a bundle. */
export interface BundleOptions extends Omit<PackOptions, "out"> {
  /** The directory of the Emscripten output. */
  readonly runtime: string;
  readonly entry: string;
  readonly wasm: string;
  /**
   * Other files of the runtime directory that the runtime loads by URL, such
   * as a pthread worker script of an older Emscripten; copied whole.
   */
  readonly include: readonly string[];
  readonly out: string;
  readonly leanVersion?: string;
  readonly githash?: string;
}

/**
 * Stores a runtime file: as itself when it fits one unencoded part (or must
 * stay whole, as the entry module that is imported by URL), else as numbered
 * parts.
 */
const storeRuntimeFile = async (
  source: string,
  name: string,
  options: {
    readonly out: string;
    readonly partSize: number;
    readonly gzip: boolean;
    readonly whole?: boolean;
  },
): Promise<BundleFile> => {
  const { size } = await fs.stat(source);
  const single = options.whole === true || (!options.gzip && size <= options.partSize);
  return storeFile(fileChunks(source), {
    dir: options.out,
    partPath: (i) => (single ? name : `${name}.${String(i).padStart(3, "0")}`),
    partSize: single ? Math.max(size, 1) : options.partSize,
    gzip: single ? false : options.gzip,
  });
};

/** Builds a bundle directory, which must not exist or be empty. */
export const writeBundle = async (options: BundleOptions): Promise<Manifest> => {
  const existing = await fs.readdir(options.out).catch(() => []);
  if (existing.length > 0) throw new Error(`${options.out} is not empty`);
  const index = await writePacks(
    { ...options, out: path.join(options.out, PACKS_DIR) },
    {
      ...(options.leanVersion === undefined ? {} : { version: options.leanVersion }),
      ...(options.githash === undefined ? {} : { githash: options.githash }),
    },
  );
  const indexName = `${PACKS_DIR}/${INDEX_NAME}`;
  const entry = await storeRuntimeFile(path.join(options.runtime, options.entry), options.entry, {
    ...options,
    whole: true,
  });
  const included = await Promise.all(
    options.include.map(
      async (name) =>
        [
          name,
          await storeRuntimeFile(path.join(options.runtime, name), name, {
            ...options,
            whole: true,
          }),
        ] as const,
    ),
  );
  [[options.entry, entry] as const, ...included]
    .filter(([, file]) => file.size > options.partSize)
    .forEach(([name]) =>
      options.log(`${name} is larger than the part size, and some static hosts may refuse it`),
    );
  const wasm = await storeRuntimeFile(
    path.join(options.runtime, options.wasm),
    options.wasm,
    options,
  );
  const indexFile = await storeRuntimeFile(path.join(options.out, indexName), indexName, {
    ...options,
    gzip: false,
  });
  const manifest: Manifest = {
    format: FORMAT_VERSION,
    lean: index.lean,
    entry: options.entry,
    wasm: options.wasm,
    packIndex: indexName,
    files: Object.fromEntries([
      [options.entry, entry],
      [options.wasm, wasm],
      [indexName, indexFile],
      ...included,
    ]),
  };
  parseManifest(JSON.parse(JSON.stringify(manifest)));
  await fs.writeFile(
    path.join(options.out, MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 1)}\n`,
  );
  return manifest;
};
