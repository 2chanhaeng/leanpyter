/**
 * Runs the kernel in headless Firefox: serves a built JupyterLite site with
 * the isolation headers, drives Firefox over WebDriver BiDi (built into
 * Firefox, no driver needed), and uses JupyterLab's service manager in the
 * page to start a `leanpyter` kernel and run cells on the mock bundle.
 *
 *     node test/e2e/firefox.ts <site-dir> [--firefox <path>]
 *
 * The site must expose the app (`"exposeAppInBrowser": true` in its
 * `jupyter-lite.json`) and hold the mock bundle at `leanpyter/`.
 */
import * as assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { DEFAULT_FIREFOX, withFirefox } from "./browser.ts";

/** How long the whole run may take, in milliseconds. */
const TIMEOUT_MS = 180_000;

/** The script evaluated in the page; it resolves with JSON text. */
const PAGE_SCRIPT = String.raw`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; !window.jupyterapp; i++) { if (i > 600) throw new Error("no window.jupyterapp"); await sleep(100); }
  const app = window.jupyterapp;
  await app.started;
  const manager = app.serviceManager;
  await manager.ready;
  await manager.kernelspecs.refreshSpecs();
  const specs = manager.kernelspecs.specs.kernelspecs;
  const result = { isolated: crossOriginIsolated, specs: Object.keys(specs), spec: specs.leanpyter };
  const kernel = await manager.kernels.startNew({ name: "leanpyter" });
  const run = async (code) => {
    const outputs = [];
    const future = kernel.requestExecute({ code });
    future.onIOPub = (m) => outputs.push({ type: m.header.msg_type, content: m.content });
    const reply = await future.done;
    return { reply: reply.content, metadata: reply.metadata, outputs };
  };
  result.banner = (await kernel.info).banner;
  result.first = await run('import Extra\n#print "hello from the worker"');
  result.retry = await run('set_option x 1\nimport Lean.Elab');
  const looping = kernel.requestExecute({ code: "#loop" });
  await sleep(1500);
  await kernel.interrupt();
  result.interrupted = (await looping.done).content;
  result.after = await run('#print "after the interrupt"');
  result.memory = await run("#memory");
  result.died = await run("#abort");
  await kernel.restart();
  result.restarted = await run('import Extra\n#print "restarted"');
  result.cache = (await caches.keys());
  await kernel.shutdown();
  return JSON.stringify(result);
})()`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { firefox: { type: "string", default: DEFAULT_FIREFOX } },
});

await withFirefox(
  { site: positionals[0] ?? "_output", firefox: values.firefox, timeoutMs: TIMEOUT_MS },
  async (page) => {
    const result = (await page.evaluate(PAGE_SCRIPT)) as Record<string, any>;
    console.log(JSON.stringify(result, null, 1));

    assert.equal(result["isolated"], true);
    assert.ok(result["specs"].includes("leanpyter"));
    assert.equal(result["spec"].display_name, "Lean 4");
    assert.match(result["banner"], /Lean 4\.36\.0, githash 0123456789abcdef/);
    assert.equal(result["first"].reply.status, "ok");
    assert.ok(
      result["first"].outputs.some(
        (o: any) => o.type === "stream" && o.content.text === "hello from the worker\n",
      ),
    );
    assert.ok(result["first"].outputs.some((o: any) => o.type === "execute_input"));
    assert.ok(result["first"].metadata.leanpyter, "execute_reply carries metadata.leanpyter");
    assert.equal(result["retry"].reply.status, "ok");
    assert.equal(result["interrupted"].ename, "Interrupted");
    assert.equal(result["after"].reply.status, "ok");
    assert.equal(result["memory"].reply.ename, "MemoryLimit");
    assert.equal(result["died"].reply.ename, "KernelDied");
    assert.equal(result["restarted"].reply.status, "ok");
    assert.ok(result["cache"].includes("leanpyter-parts-v1"));
    console.log("firefox: all checks passed");
  },
);
