import * as assert from "node:assert/strict";
import * as os from "node:os";
import { after, before, suite, test } from "node:test";
import { readKernelspec, type Kernelspec } from "../../src/jupyter/kernelspec.ts";
import { startKernel } from "../../src/jupyter/session.ts";
import { removeTestKernelspec, writeTestKernelspec } from "./helpers.ts";

suite("kernel session", () => {
  let spec: Kernelspec;

  before(async () => {
    spec = await readKernelspec(await writeTestKernelspec());
  });

  after(() => removeTestKernelspec(spec.dir));

  test("a real kernel answers kernel_info and exits on shutdown", async () => {
    const kernel = await startKernel(spec, { cwd: os.tmpdir() });
    assert.equal(kernel.info["implementation"], "leanpyter");
    assert.equal(kernel.info["protocol_version"], "5.3");
    assert.equal((kernel.info["language_info"] as { name: string }).name, "lean4");
    assert.equal(await kernel.heartbeat(), true);
    await kernel.shutdown();
    assert.deepEqual(await kernel.exited, { code: 0, signal: null });
  });
});
