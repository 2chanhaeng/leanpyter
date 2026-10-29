import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, suite, test } from "node:test";
import {
  findKernelspecs,
  jupyterPath,
  leanKernelspecs,
  userDataDir,
} from "../../src/jupyter/kernelspec.ts";

suite("kernelspec discovery", () => {
  let root: string;

  /** Writes `<root>/<dir>/kernels/<name>/kernel.json`. */
  const writeSpec = async (dir: string, name: string, json: object): Promise<void> => {
    const spec = path.join(root, dir, "kernels", name);
    await fs.mkdir(spec, { recursive: true });
    await fs.writeFile(path.join(spec, "kernel.json"), JSON.stringify(json));
  };

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "leanpyter-discovery-"));
    await writeSpec("first", "leanpyter", {
      argv: ["a"],
      display_name: "Lean 4",
      language: "lean4",
    });
    await writeSpec("second", "leanpyter", { argv: ["b"], display_name: "Old", language: "lean4" });
    await writeSpec("second", "lean-mathlib", { argv: ["c"], language: "lean4" });
    await writeSpec("second", "python3", { argv: ["python"], language: "python" });
    await writeSpec("second", "broken", { language: "lean4" });
  });

  after(() => fs.rm(root, { recursive: true, force: true }));

  test("data directories follow jupyter_core's order", () => {
    assert.deepEqual(jupyterPath({ JUPYTER_PATH: "/a/:/b" }, "darwin", "/h"), [
      "/a",
      "/b",
      "/h/Library/Jupyter",
      "/usr/local/share/jupyter",
      "/usr/share/jupyter",
    ]);
    assert.equal(userDataDir({}, "linux", "/h"), "/h/.local/share/jupyter");
    assert.equal(userDataDir({ XDG_DATA_HOME: "/x" }, "linux", "/h"), "/x/jupyter");
    assert.equal(userDataDir({ JUPYTER_DATA_DIR: "/d" }, "darwin", "/h"), "/d");
  });

  test("earlier directories win and only Lean kernelspecs are kept", async () => {
    const dirs = ["first", "missing", "second"].map((d) => path.join(root, d));
    const specs = leanKernelspecs(await findKernelspecs(dirs));
    assert.deepEqual(
      specs.map((s) => [s.name, s.argv[0]]),
      [
        ["leanpyter", "a"],
        ["lean-mathlib", "c"],
      ],
    );
  });
});
