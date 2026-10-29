import * as assert from "node:assert/strict";
import { suite, test } from "node:test";
import {
  expandVariables,
  kernelArgv,
  kernelEnv,
  parseKernelspec,
} from "../../src/jupyter/kernelspec.ts";

const spec = parseKernelspec("/k/lean", {
  argv: ["{resource_dir}/leanpyter", "-f", "{connection_file}"],
  display_name: "Lean 4",
  language: "lean4",
  interrupt_mode: "message",
  env: { LEAN_SYSROOT: "/lean", PATH_COPY: "${PATH}:$HOME/bin", N: 1 },
});

suite("kernelspecs", () => {
  test("kernel.json is read", () => {
    assert.equal(spec.name, "lean");
    assert.equal(spec.displayName, "Lean 4");
    assert.equal(spec.interruptMode, "message");
    assert.deepEqual(spec.env, { LEAN_SYSROOT: "/lean", PATH_COPY: "${PATH}:$HOME/bin" });
    assert.equal(parseKernelspec("/k/x", { argv: ["x"] }).interruptMode, "signal");
    assert.throws(() => parseKernelspec("/k/x", { argv: [] }), /no argv/);
  });

  test("argv placeholders are filled in", () => {
    assert.deepEqual(kernelArgv(spec, "/tmp/c.json"), ["/k/lean/leanpyter", "-f", "/tmp/c.json"]);
  });

  test("variables are expanded from the base environment", () => {
    assert.equal(expandVariables("${A}-$B-$C", { A: "a", B: "b" }), "a-b-$C");
    const env = kernelEnv(spec, { PATH: "/usr/bin", HOME: "/h", KEEP: "1" });
    assert.equal(env["PATH_COPY"], "/usr/bin:/h/bin");
    assert.equal(env["KEEP"], "1");
  });
});
