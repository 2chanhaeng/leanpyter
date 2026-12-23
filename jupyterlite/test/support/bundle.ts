/**
 * Mock bundles for tests: a fake `lib/lean` tree with `.olean` headers and
 * `.ilean` imports, a fake runtime, and the real packer's output from them.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { LeanBuild, Manifest } from "../../src/bundle/format.ts";
import { writeBundle } from "../../src/packer/bundle.ts";
import { oleanHeader } from "../../src/packer/olean.ts";

/** The Lean build of mock bundles. */
export const MOCK_LEAN: LeanBuild = Object.freeze({
  version: "4.36.0",
  githash: "0123456789abcdef0123456789abcdef01234567",
});

/** A module of a fake tree: its name, its size, and the modules it imports. */
export interface FakeModule {
  readonly name: string;
  readonly size: number;
  readonly imports?: readonly string[];
}

/** The modules of the default fake tree. `Lean`'s imports of `Std` are hidden from the packer. */
export const FAKE_MODULES: readonly FakeModule[] = Object.freeze([
  { name: "Init", size: 3000 },
  { name: "Init.Prelude", size: 9000 },
  { name: "Init.Data.Nat", size: 5000, imports: ["Init.Prelude"] },
  { name: "Std", size: 2000, imports: ["Init"] },
  { name: "Std.Data.HashMap", size: 7000, imports: ["Init.Data.Nat"] },
  { name: "Lean", size: 4000 },
  { name: "Lean.Elab", size: 8000 },
  { name: "Extra", size: 1500 },
]);

/** Temporary directories made by this test file, removed by `removeTempDirs`. */
const created: string[] = [];

/** A new temporary directory. */
export const tempDir = async (prefix: string): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `leanpyter-${prefix}-`));
  created.push(dir);
  return dir;
};

/** Removes the temporary directories made so far. */
export const removeTempDirs = async (): Promise<void> => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
};

/** Bytes of a fake `.olean` file: a header and deterministic content. */
export const fakeOlean = (module: FakeModule, lean: LeanBuild = MOCK_LEAN): Uint8Array => {
  const header = oleanHeader({
    formatVersion: 2,
    flags: 1,
    leanVersion: lean.version,
    githash: lean.githash,
  });
  const body = new Uint8Array(Math.max(module.size - header.length, 0)).map(
    (_, i) => (i * 31 + module.name.length) % 251,
  );
  return new Uint8Array([...header, ...body]);
};

/** Writes a fake `lib/lean` tree. */
export const writeFakeLib = async (
  dir: string,
  modules: readonly FakeModule[] = FAKE_MODULES,
  lean?: LeanBuild,
): Promise<void> => {
  for (const module of modules) {
    const base = path.join(dir, ...module.name.split("."));
    await fs.mkdir(path.dirname(base), { recursive: true });
    await fs.writeFile(`${base}.olean`, fakeOlean(module, lean));
    await fs.writeFile(`${base}.olean.private`, "private");
    const directImports = (module.imports ?? []).map((m) => [m, false, false, false]);
    await fs.writeFile(
      `${base}.ilean`,
      JSON.stringify({ version: 5, module: module.name, directImports }),
    );
  }
};

/** A built mock bundle. */
export interface MockBundle {
  readonly dir: string;
  readonly lib: string;
  readonly manifest: Manifest;
}

/** Builds a mock bundle with small parts, so files span several. */
export const buildMockBundle = async (
  options: { readonly gzip?: boolean; readonly partSize?: number } = {},
): Promise<MockBundle> => {
  const root = await tempDir("bundle");
  const lib = path.join(root, "lib");
  const runtime = path.join(root, "runtime");
  const dir = path.join(root, "bundle");
  await writeFakeLib(lib);
  await fs.mkdir(runtime);
  await fs.writeFile(
    path.join(runtime, "leanpyter.mjs"),
    "export default async () => { throw new Error('mock'); };\n",
  );
  await fs.writeFile(path.join(runtime, "leanpyter.wasm"), randomBytes(10_000));
  const manifest = await writeBundle({
    libs: [lib],
    runtime,
    entry: "leanpyter.mjs",
    wasm: "leanpyter.wasm",
    include: [],
    out: dir,
    partSize: options.partSize ?? 4096,
    gzip: options.gzip ?? true,
    extensions: [".olean"],
    only: [],
    requires: {},
    log: () => undefined,
  });
  return { dir, lib, manifest };
};
