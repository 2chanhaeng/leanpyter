import * as assert from "node:assert/strict";
import { suite, test } from "node:test";
import { parseManifest, parsePackIndex, withRequirements } from "../src/bundle/format.ts";

/** A valid SHA-256. */
const sha = "a".repeat(64);

/** A valid manifest, changed by `edit`. */
const manifest = (
  edit: (m: Record<string, unknown>) => void = () => undefined,
): Record<string, unknown> => {
  const m: Record<string, unknown> = {
    format: 1,
    lean: { version: "4.36.0", githash: "g" },
    entry: "leanpyter.mjs",
    wasm: "leanpyter.wasm",
    packIndex: "packs/index.json",
    files: {
      "leanpyter.mjs": {
        encoding: "identity",
        size: 3,
        sha256: sha,
        parts: [{ path: "leanpyter.mjs", size: 3, sha256: sha }],
      },
      "leanpyter.wasm": {
        encoding: "gzip",
        size: 100,
        sha256: sha,
        parts: [
          { path: "leanpyter.wasm.000", size: 10, sha256: sha },
          { path: "leanpyter.wasm.001", size: 5, sha256: sha },
        ],
      },
      "packs/index.json": {
        encoding: "identity",
        size: 2,
        sha256: sha,
        parts: [{ path: "packs/index.json", size: 2, sha256: sha }],
      },
    },
  };
  edit(m);
  return m;
};

/** A valid pack index with one pack. */
const index = (files: readonly Record<string, unknown>[]): Record<string, unknown> => ({
  format: 1,
  lean: { version: "4.36.0", githash: "g" },
  packs: {
    Init: {
      encoding: "identity",
      size: 30,
      requires: [],
      parts: [{ path: "Init-000.bin", size: 30, sha256: sha }],
      files,
    },
  },
});

suite("manifest", () => {
  test("a valid manifest is read", () => {
    const m = parseManifest(manifest());
    assert.equal(m.files["leanpyter.wasm"]!.parts.length, 2);
    assert.equal(m.packIndex, "packs/index.json");
  });

  test("another format version is refused", () => {
    assert.throws(() => parseManifest(manifest((m) => (m["format"] = 2))), /unsupported format 2/);
  });

  test("paths must stay below the bundle", () => {
    for (const bad of ["../x", "/x", "https://example.com/x", "a//b", ""]) {
      assert.throws(() => parseManifest(manifest((m) => (m["wasm"] = bad))), /relative path/);
    }
  });

  test("named files must be listed", () => {
    assert.throws(
      () => parseManifest(manifest((m) => (m["wasm"] = "other.wasm"))),
      /wasm 'other\.wasm' is not in 'files'/,
    );
  });

  test("the entry module must be one part at its own path", () => {
    const split = manifest((m) => {
      (m["files"] as Record<string, unknown>)["leanpyter.mjs"] = {
        encoding: "identity",
        size: 3,
        sha256: sha,
        parts: [{ path: "leanpyter.mjs.000", size: 3, sha256: sha }],
      };
    });
    assert.throws(() => parseManifest(split), /imported by URL/);
  });

  test("unencoded parts must add up to the file", () => {
    const short = manifest((m) => {
      (m["files"] as Record<string, Record<string, unknown>>)["packs/index.json"]!["size"] = 5;
    });
    assert.throws(() => parseManifest(short), /parts hold 2 bytes but the file has 5/);
  });

  test("hashes must be hex SHA-256", () => {
    const bad = manifest((m) => {
      (m["files"] as Record<string, Record<string, unknown>>)["leanpyter.wasm"]!["sha256"] = "xyz";
    });
    assert.throws(() => parseManifest(bad), /hex SHA-256/);
  });
});

suite("pack index", () => {
  test("files must lie in order within the pack", () => {
    const ok = [
      { path: "Init.olean", offset: 0, size: 10, sha256: sha },
      { path: "Init/A.olean", offset: 10, size: 20, sha256: sha },
    ];
    assert.equal(parsePackIndex(index(ok)).packs["Init"]!.files.length, 2);
    const overlapping = [ok[0]!, { ...ok[1]!, offset: 5 }];
    assert.throws(() => parsePackIndex(index(overlapping)), /overlaps/);
    const beyond = [ok[0]!, { ...ok[1]!, size: 21 }];
    assert.throws(() => parsePackIndex(index(beyond)), /ends after the pack/);
  });

  test("requirements come first, transitively, without repeats or cycles", () => {
    const packs = {
      A: { requires: ["B", "C"] },
      B: { requires: ["C"] },
      C: { requires: ["A"] },
      D: { requires: [] },
    };
    assert.deepEqual(withRequirements(packs, ["A"]), ["C", "B", "A"]);
    assert.deepEqual(withRequirements(packs, ["D", "B", "Unknown"]), ["D", "A", "C", "B"]);
    assert.deepEqual(withRequirements(packs, []), []);
  });
});
