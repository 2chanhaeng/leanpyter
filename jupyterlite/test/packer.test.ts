import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, suite, test } from "node:test";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { parsePackIndex, type Manifest, type PackIndex } from "../src/bundle/format.ts";
import { loadStored, noStore, type Fetcher } from "../src/bundle/fetcher.ts";
import { verifyPackFiles, writePack, type PackFileSystem } from "../src/bundle/packs.ts";
import { parseObject } from "../src/json.ts";
import { writePacks, type PackOptions } from "../src/packer/bundle.ts";
import { parseOleanHeader, oleanHeader } from "../src/packer/olean.ts";
import { directImports, libraryOfPath } from "../src/packer/scan.ts";
import { verifyBundle, fileFetch } from "../src/packer/verify.ts";
import {
  buildMockBundle,
  FAKE_MODULES,
  fakeOlean,
  MOCK_LEAN,
  removeTempDirs,
  tempDir,
  writeFakeLib,
} from "./support/bundle.ts";

/** A fetcher over `file:` URLs without a cache. */
const fileFetcher: Fetcher = Object.freeze({
  fetch: fileFetch,
  store: noStore(),
  pageOrigin: undefined,
});

/** Packs a fake tree into a temporary directory. */
const packFake = async (
  overrides: Partial<PackOptions> = {},
): Promise<{ readonly out: string; readonly lib: string; readonly index: PackIndex }> => {
  const lib = await tempDir("lib");
  await writeFakeLib(lib);
  const out = await tempDir("packs");
  const index = await writePacks({
    libs: [lib],
    out,
    partSize: 1000,
    gzip: true,
    extensions: [".olean"],
    only: [],
    requires: {},
    log: () => undefined,
    ...overrides,
  });
  return { out, lib, index };
};

/** An in-memory file system. */
const memoryFs = (): PackFileSystem & {
  readonly files: Map<string, Uint8Array>;
  readonly dirs: Set<string>;
} => {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  return {
    files,
    dirs,
    mkdirTree: (p) => void dirs.add(p),
    writeFile: (p, data) => void files.set(p, data),
  };
};

after(removeTempDirs);

suite("olean headers", () => {
  test("headers round-trip", () => {
    const header = {
      formatVersion: 2,
      flags: 1,
      leanVersion: "4.36.0",
      githash: MOCK_LEAN.githash,
    };
    assert.deepEqual(parseOleanHeader(oleanHeader(header), "x.olean"), header);
  });

  test("other files are refused", () => {
    assert.throws(() => parseOleanHeader(new Uint8Array(100), "x.olean"), /not an \.olean file/);
  });
});

suite("library scanning", () => {
  test("paths belong to their first component", () => {
    assert.equal(libraryOfPath("Init/Data/Nat.olean"), "Init");
    assert.equal(libraryOfPath("Init.olean"), "Init");
    assert.equal(libraryOfPath("Mathlib"), "Mathlib");
  });

  test("directImports is read in its known shapes", () => {
    assert.deepEqual(directImports({ directImports: [["A.B", false], { module: "C" }, "D", 3] }), [
      "A.B",
      "C",
      "D",
    ]);
    assert.deepEqual(directImports({}), []);
  });
});

suite("packs", () => {
  test("each library is a pack whose requirements come from .ilean files", async () => {
    const { index } = await packFake();
    assert.deepEqual(Object.keys(index.packs).sort(), ["Extra", "Init", "Lean", "Std"]);
    assert.deepEqual(index.packs["Std"]!.requires, ["Init"]);
    assert.deepEqual(index.packs["Init"]!.requires, []);
    assert.deepEqual(index.lean, MOCK_LEAN);
    assert.deepEqual(
      index.packs["Init"]!.files.map((f) => f.path),
      ["Init.olean", "Init/Data/Nat.olean", "Init/Prelude.olean"],
    );
  });

  test("--requires adds requirements, and only packed libraries are kept", async () => {
    const { index } = await packFake({
      requires: { Lean: ["Std", "Mathlib"] },
      only: ["Init", "Std", "Lean"],
    });
    assert.deepEqual(index.packs["Lean"]!.requires, ["Std"]);
    assert.equal(index.packs["Extra"], undefined);
  });

  test("a requirement on a library packed elsewhere is kept", async () => {
    const { index } = await packFake({
      requires: { Lean: ["Std", "Mathlib"] },
      only: ["Lean"],
      external: ["Std", "Init"],
    });
    assert.deepEqual(index.packs["Lean"]!.requires, ["Std"]);
    assert.deepEqual(Object.keys(index.packs), ["Lean"]);
  });

  test("parts stay within the part size", async () => {
    const { out, index } = await packFake({ partSize: 1000 });
    for (const pack of Object.values(index.packs)) {
      assert.ok(pack.parts.length >= 1);
      for (const part of pack.parts) {
        assert.ok(part.size <= 1000);
        assert.equal((await fs.stat(path.join(out, part.path))).size, part.size);
      }
    }
  });

  for (const gzip of [true, false]) {
    test(`unpacking restores every file (${gzip ? "gzip" : "identity"})`, async () => {
      const { out, lib, index } = await packFake({ gzip, partSize: 2048 });
      const parsed = parsePackIndex(
        parseObject(await fs.readFile(path.join(out, "index.json"), "utf8"), "index"),
      );
      assert.deepEqual(parsed, index);
      const base = pathToFileURL(`${out}/`);
      const target = memoryFs();
      for (const [name, pack] of Object.entries(parsed.packs)) {
        const content = await loadStored(fileFetcher, base, pack, name);
        await verifyPackFiles(name, pack, content);
        writePack(target, "/lib/lean", pack, content);
      }
      assert.equal(target.files.size, FAKE_MODULES.length);
      for (const module of FAKE_MODULES) {
        const relative = `${module.name.split(".").join("/")}.olean`;
        const unpacked = target.files.get(`/lib/lean/${relative}`);
        assert.deepEqual(unpacked, new Uint8Array(await fs.readFile(path.join(lib, relative))));
      }
      assert.ok(target.dirs.has("/lib/lean/Init/Data"));
    });
  }

  test("a corrupt part is named", async () => {
    const { out, index } = await packFake({ partSize: 1000, gzip: false });
    const part = index.packs["Init"]!.parts[1]!;
    const file = path.join(out, part.path);
    const bytes = await fs.readFile(file);
    bytes[3] = bytes[3]! ^ 1;
    await fs.writeFile(file, bytes);
    await assert.rejects(
      loadStored(fileFetcher, pathToFileURL(`${out}/`), index.packs["Init"]!, "pack Init"),
      new RegExp(`integrity check failed for .*${part.path}: expected SHA-256 ${part.sha256}`),
    );
  });

  test("a file whose content differs from the index is named", async () => {
    const { out, index } = await packFake();
    const pack = index.packs["Init"]!;
    const content = await loadStored(fileFetcher, pathToFileURL(`${out}/`), pack, "pack Init");
    const victim = pack.files[1]!;
    content[victim.offset + 100] = content[victim.offset + 100]! ^ 1;
    await assert.rejects(
      verifyPackFiles("Init", pack, content),
      /integrity check failed for Init\/Data\/Nat\.olean in pack Init/,
    );
  });

  test("a missing part names its URL", async () => {
    const { out, index } = await packFake();
    await fs.rm(path.join(out, index.packs["Lean"]!.parts[0]!.path));
    await assert.rejects(
      loadStored(fileFetcher, pathToFileURL(`${out}/`), index.packs["Lean"]!, "pack Lean"),
      /could not fetch file:.*Lean-000\.bin: HTTP 404/,
    );
  });

  test(".olean files of different Lean builds are refused", async () => {
    const lib = await tempDir("lib");
    await writeFakeLib(lib);
    await fs.writeFile(
      path.join(lib, "Extra.olean"),
      fakeOlean({ name: "Extra", size: 500 }, { version: "4.35.0", githash: "f".repeat(40) }),
    );
    await assert.rejects(
      writePacks({
        libs: [lib],
        out: await tempDir("packs"),
        partSize: 1000,
        gzip: false,
        extensions: [".olean"],
        only: [],
        requires: {},
        log: () => undefined,
      }),
      /different Lean builds/,
    );
  });
});

suite("bundles", () => {
  test("the manifest lists the runtime in parts and the pack index", async () => {
    const { manifest } = await buildMockBundle({ partSize: 4096 });
    assert.equal(manifest.entry, "leanpyter.mjs");
    assert.deepEqual(
      manifest.files["leanpyter.mjs"]!.parts.map((p) => p.path),
      ["leanpyter.mjs"],
    );
    const wasm = manifest.files["leanpyter.wasm"]!;
    assert.equal(wasm.size, 10_000);
    assert.ok(wasm.parts.length >= 3, "10 000 random bytes need three 4 KiB parts");
    assert.deepEqual(wasm.parts.map((p) => p.path).slice(0, 2), [
      "leanpyter.wasm.000",
      "leanpyter.wasm.001",
    ]);
    assert.equal(manifest.packIndex, "packs/index.json");
    assert.deepEqual(manifest.lean, MOCK_LEAN);
  });

  test("a file that fits one part keeps its name", async () => {
    const { manifest } = await buildMockBundle({ partSize: 1 << 20, gzip: false });
    assert.deepEqual(
      manifest.files["leanpyter.wasm"]!.parts.map((p) => p.path),
      ["leanpyter.wasm"],
    );
  });

  test("verify accepts a bundle and names a corrupt file", async () => {
    const { dir, manifest } = await buildMockBundle();
    const verified = await verifyBundle(dir);
    assert.equal(verified.packs, 4);
    assert.equal(verified.files, FAKE_MODULES.length);
    const part = manifest.files["leanpyter.wasm"]!.parts[0]!;
    await fs.writeFile(path.join(dir, part.path), "garbage");
    await assert.rejects(
      verifyBundle(dir),
      new RegExp(`integrity check failed for .*${part.path.replace(/\./g, "\\.")}`),
    );
  });

  test("the command line builds and verifies a bundle", async () => {
    const lib = await tempDir("lib");
    await writeFakeLib(lib);
    const runtime = await tempDir("runtime");
    await fs.writeFile(path.join(runtime, "leanpyter.mjs"), "export default null;\n");
    await fs.writeFile(path.join(runtime, "leanpyter.wasm"), new Uint8Array(5000).fill(7));
    await fs.writeFile(path.join(runtime, "leanpyter.worker.js"), "// pthread worker\n");
    const out = path.join(await tempDir("out"), "bundle");
    const cli = new URL("../src/packer/cli.ts", import.meta.url).pathname;
    const run = (args: readonly string[]) => promisify(execFile)(process.execPath, [cli, ...args]);
    const built = await run([
      "bundle",
      "--runtime",
      runtime,
      "--lib",
      lib,
      "--out",
      out,
      "--part-size",
      "2000",
      "--requires",
      "Lean=Std",
      "--include",
      "leanpyter.worker.js",
    ]);
    assert.match(built.stdout, /wrote a bundle for Lean 4\.36\.0/);
    const verified = await run(["verify", out]);
    assert.match(verified.stdout, /bundle OK: Lean 4\.36\.0 .* 4 packs, 16 files/);
    const index = JSON.parse(
      await fs.readFile(path.join(out, "packs", "index.json"), "utf8"),
    ) as PackIndex;
    assert.deepEqual(index.packs["Lean"]!.requires, ["Std"]);
    const manifest = JSON.parse(
      await fs.readFile(path.join(out, "leanpyter-bundle.json"), "utf8"),
    ) as Manifest;
    assert.deepEqual(
      manifest.files["leanpyter.worker.js"]!.parts.map((p) => p.path),
      ["leanpyter.worker.js"],
    );
    assert.equal(
      await fs.readFile(path.join(out, "leanpyter.worker.js"), "utf8"),
      "// pthread worker\n",
    );
    await assert.rejects(
      run(["bundle", "--runtime", runtime, "--lib", lib, "--out", out]),
      /is not empty/,
    );
  });
});
