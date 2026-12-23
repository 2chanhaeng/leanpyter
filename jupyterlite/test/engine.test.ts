import * as assert from "node:assert/strict";
import { suite, test } from "node:test";
import type { Pack, PackIndex } from "../src/bundle/format.ts";
import { importReserve, initSettings } from "../src/worker/engine.ts";

/** A pack of `size` decoded bytes that requires `requires`. */
const pack = (size: number, requires: readonly string[] = []): Pack => ({
  encoding: "gzip",
  size,
  requires,
  parts: [],
  files: [],
});

/** An index of Lean's three libraries. */
const INDEX: PackIndex = {
  format: 1,
  lean: { version: "4.36.0", githash: "g" },
  packs: { Init: pack(100), Std: pack(50, ["Init"]), Lean: pack(400, ["Init", "Std"]) },
};

suite("import reserve", () => {
  test("is the largest library with its requirements, grown by half", () => {
    assert.equal(importReserve(INDEX), 825);
  });

  test("is left to Lean without packs", () => {
    assert.equal(importReserve({ ...INDEX, packs: {} }), undefined);
    assert.deepEqual(initSettings({ searchPath: "/lib/lean" }, undefined), {
      searchPath: "/lib/lean",
    });
  });

  test("is added to the settings unless they give one", () => {
    assert.equal(initSettings({ searchPath: "/l" }, INDEX).importReserveBytes, 825);
    assert.equal(
      initSettings({ searchPath: "/l", importReserveBytes: 7 }, INDEX).importReserveBytes,
      7,
    );
  });
});
