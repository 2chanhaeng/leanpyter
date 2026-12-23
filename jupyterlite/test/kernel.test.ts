import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { after, before, suite, test } from "node:test";
import { isProblem } from "../src/session.ts";
import { buildMockBundle, MOCK_LEAN, removeTempDirs, type MockBundle } from "./support/bundle.ts";
import {
  delay,
  fetched,
  ofType,
  only,
  siteFor,
  startKernel,
  streamText,
  type Site,
  type TestKernel,
} from "./support/harness.ts";

/** Starts a kernel on a fresh copy of the bundle, so caches do not carry over between tests. */
const freshKernel = async (
  bundle: MockBundle,
  options?: Parameters<typeof startKernel>[1],
): Promise<{ site: Site; kernel: TestKernel }> => {
  const site = await siteFor(bundle.dir);
  return { site, kernel: startKernel(site, options) };
};

suite("kernel on the mock module", () => {
  let bundle: MockBundle;
  const kernels: TestKernel[] = [];
  const track = (k: { site: Site; kernel: TestKernel }) => (kernels.push(k.kernel), k);

  before(async () => {
    bundle = await buildMockBundle();
  });

  after(async () => {
    kernels.forEach((k) => k.dispose());
    await removeTempDirs();
  });

  test("kernel_info names the Lean build in the banner", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const reply = only(await kernel.request("kernel_info_request"), "kernel_info_reply");
    assert.equal(reply.content["implementation"], "leanpyter");
    assert.match(
      String(reply.content["banner"]),
      new RegExp(`Lean ${MOCK_LEAN.version}, githash ${MOCK_LEAN.githash}`),
    );
    assert.deepEqual((reply.content["language_info"] as Record<string, unknown>)["name"], "lean4");
    assert.equal(reply.channel, "shell");
  });

  test("an execution sends execute_input, streams, and a reply with Lean's metadata", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const messages = await kernel.request("execute_request", {
      code: '#print "hello"\n#warn "careful"',
      user_expressions: { x: "1 + 1" },
    });
    const types = messages.map((m) => m.header.msg_type);
    assert.equal(types[0], "status");
    assert.equal(messages[0]!.content["execution_state"], "busy");
    assert.equal(types.at(-1), "status");
    assert.equal(messages.at(-1)!.content["execution_state"], "idle");
    assert.deepEqual(only(messages, "execute_input").content, {
      code: '#print "hello"\n#warn "careful"',
      execution_count: 1,
    });
    assert.equal(streamText(messages, "stdout"), "hello\n");
    assert.equal(streamText(messages, "stderr"), "careful\n");
    const reply = only(messages, "execute_reply");
    assert.equal(reply.content["status"], "ok");
    assert.equal(reply.content["execution_count"], 1);
    assert.deepEqual(reply.content["user_expressions"], {
      x: { status: "ok", data: { "text/plain": "value of 1 + 1" }, metadata: {} },
    });
    assert.deepEqual(reply.metadata, { leanpyter: { diagnostics: [] } });
    assert.ok(types.indexOf("execute_input") < types.indexOf("stream"));
    assert.ok(types.indexOf("stream") < types.indexOf("execute_reply"));
  });

  test("silent executions and store_history: false do not advance the count", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const silent = await kernel.request("execute_request", {
      code: '#print "quiet"',
      silent: true,
    });
    assert.equal(ofType(silent, "execute_input").length, 0);
    assert.equal(ofType(silent, "stream").length, 0);
    assert.equal(only(silent, "execute_reply").content["execution_count"], 0);
    const unstored = await kernel.request("execute_request", { code: "", store_history: false });
    assert.equal(only(unstored, "execute_input").content["execution_count"], 0);
    const stored = await kernel.request("execute_request", { code: "" });
    assert.equal(only(stored, "execute_input").content["execution_count"], 1);
    assert.equal(only(stored, "execute_reply").content["execution_count"], 1);
  });

  test("a failure shows an error output and aborts executions already queued", async () => {
    const { kernel } = track(await freshKernel(bundle));
    await kernel.request("execute_request", { code: "" });
    const failing = kernel.start("execute_request", { code: '#fail "boom"' });
    const queued = kernel.start("execute_request", { code: '#print "never"' });
    const tolerant = kernel.start("execute_request", { code: '#print "never either"' });
    const completion = kernel.start("complete_request", { code: "Nat.", cursor_pos: 4 });
    const failed = await failing.done;
    assert.equal(only(failed, "error").content["ename"], "LeanError");
    assert.equal(only(failed, "execute_reply").content["status"], "error");
    const aborted = await queued.done;
    assert.deepEqual(only(aborted, "execute_reply").content, { status: "aborted" });
    assert.equal(ofType(aborted, "execute_input").length, 0);
    assert.equal(ofType(await tolerant.done, "stream").length, 0);
    assert.equal(only(await completion.done, "complete_reply").content["status"], "ok");
    const later = await kernel.request("execute_request", { code: '#print "after"' });
    assert.equal(streamText(later, "stdout"), "after\n");
    assert.equal(only(later, "execute_reply").content["execution_count"], 3);
  });

  test("stop_on_error: false does not abort the queue", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const failing = kernel.start("execute_request", { code: '#fail "boom"', stop_on_error: false });
    const queued = kernel.start("execute_request", { code: '#print "runs"' });
    await failing.done;
    const ran = await queued.done;
    assert.equal(only(ran, "execute_reply").content["status"], "ok");
    assert.equal(streamText(ran, "stdout"), "runs\n");
  });

  test("an interrupt sets the shared flag of a running cell", async () => {
    const { kernel } = track(await freshKernel(bundle));
    await kernel.request("execute_request", { code: "" });
    const looping = kernel.start("execute_request", { code: "#loop" });
    await delay(300);
    kernel.core.interrupt();
    const messages = await looping.done;
    assert.equal(only(messages, "error").content["ename"], "Interrupted");
    assert.equal(only(messages, "execute_reply").content["ename"], "Interrupted");
    const next = await kernel.request("execute_request", { code: '#print "still alive"' });
    assert.equal(streamText(next, "stdout"), "still alive\n");
  });

  test("interrupt_request on the control channel interrupts too", async () => {
    const { kernel } = track(await freshKernel(bundle));
    await kernel.request("execute_request", { code: "" });
    const looping = kernel.start("execute_request", { code: "#loop" });
    await delay(300);
    const interrupt = await kernel.request("interrupt_request");
    const reply = only(interrupt, "interrupt_reply");
    assert.equal(reply.channel, "control");
    assert.deepEqual(reply.content, { status: "ok" });
    assert.equal(only(await looping.done, "execute_reply").content["ename"], "Interrupted");
  });

  test("an import of a library not loaded yet loads its pack first", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const messages = await kernel.request("execute_request", { code: 'import Extra\n#print "ok"' });
    assert.equal(only(messages, "execute_reply").content["status"], "ok");
    assert.equal(kernel.session.isLoaded("Extra"), true);
    const updates = [
      ...ofType(messages, "display_data"),
      ...ofType(messages, "update_display_data"),
    ];
    assert.ok(updates.length >= 1, "progress is shown");
    assert.match(
      String((updates.at(-1)!.content["data"] as Record<string, unknown>)["text/plain"]),
      /loaded (Init and )?Extra/,
    );
  });

  test("a module Lean reports missing is loaded and the cell runs again", async () => {
    const { kernel } = track(await freshKernel(bundle));
    await kernel.request("execute_request", { code: "" });
    // The header scan stops at `set_option`, so only Lean's missingModule names Extra.
    const messages = await kernel.request("execute_request", {
      code: "set_option x 1\nimport Extra",
    });
    const reply = only(messages, "execute_reply");
    assert.equal(
      reply.content["status"],
      "ok",
      JSON.stringify(messages.map((m) => [m.header.msg_type, m.content])),
    );
    assert.equal(ofType(messages, "error").length, 0, "the first attempt's error is not shown");
    assert.equal(kernel.session.isLoaded("Extra"), true);
    assert.equal(reply.content["execution_count"], 3, "each attempt counts in Lean");
  });

  test("a library without a pack fails with Lean's error and a hint", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const messages = await kernel.request("execute_request", { code: "import Mathlib" });
    const reply = only(messages, "execute_reply");
    assert.equal(reply.content["status"], "error");
    assert.equal(
      (reply.metadata["leanpyter"] as Record<string, unknown>)["missingModule"],
      "Mathlib",
    );
    assert.match(
      streamText(messages, "stderr"),
      /no pack for Mathlib; it has Extra, Init, Lean, and Std/,
    );
    assert.match(
      String(only(messages, "error").content["evalue"]),
      /unknown module prefix 'Mathlib'/,
    );
  });

  test("MemoryLimit errors and the memory notice pass through unchanged", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const notice = await kernel.request("execute_request", { code: "#notice" });
    assert.match(
      streamText(notice, "stderr"),
      /^leanpyter: 3100 MiB of the 4096 MiB address space is in use/,
    );
    const refused = await kernel.request("execute_request", { code: "#memory" });
    const error = only(refused, "error");
    assert.equal(error.content["ename"], "MemoryLimit");
    assert.match(String(error.content["evalue"]), /^leanpyter: not enough memory for this import/);
    assert.equal(only(refused, "execute_reply").content["ename"], "MemoryLimit");
  });

  test("a dying runtime is reported, and a new kernel on the same site starts from the cache", async () => {
    const { site, kernel } = track(await freshKernel(bundle));
    await kernel.request("execute_request", { code: "import Std" });
    const died = await kernel.request("execute_request", { code: '#print "before"\n#abort' });
    assert.equal(streamText(died, "stdout"), "before\n");
    const error = only(died, "error");
    assert.equal(error.content["ename"], "KernelDied");
    assert.match(String(error.content["evalue"]), /aborted \(OOM\)/);
    assert.match(String(error.content["evalue"]), /INTERNAL PANIC: out of memory/);
    assert.match(String(error.content["evalue"]), /Restart the kernel/);
    assert.equal(only(died, "execute_reply").content["status"], "error");
    const after = await kernel.request("execute_request", { code: "" });
    assert.equal(only(after, "error").content["ename"], "KernelDied");
    const info = only(await kernel.request("kernel_info_request"), "kernel_info_reply");
    assert.match(String(info.content["banner"]), /githash/);
    kernel.dispose();

    const partsBefore = (await fetched(site)).filter((u) => u.endsWith(".bin")).length;
    const restarted = startKernel(site);
    kernels.push(restarted);
    const fresh = await restarted.request("execute_request", {
      code: 'import Std\n#print "again"',
    });
    assert.equal(streamText(fresh, "stdout"), "again\n");
    assert.equal(only(fresh, "execute_reply").content["execution_count"], 1);
    const partsAfter = (await fetched(site)).filter((u) => u.endsWith(".bin")).length;
    assert.equal(partsAfter, partsBefore, "packs come from the cache");
  });

  test("an exit of the runtime is a death too", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const messages = await kernel.request("execute_request", { code: "#exit" });
    assert.match(String(only(messages, "error").content["evalue"]), /exited with status 1/);
  });

  test("complete, inspect, is_complete, comm_info, and comm_open are answered", async () => {
    const { kernel } = track(await freshKernel(bundle));
    const complete = only(
      await kernel.request("complete_request", { code: "Nat.", cursor_pos: 4 }),
      "complete_reply",
    );
    assert.deepEqual(complete.content["matches"], ["Nat.add", "Nat.succ"]);
    const inspect = only(
      await kernel.request("inspect_request", { code: "Nat", cursor_pos: 1 }),
      "inspect_reply",
    );
    assert.equal(inspect.content["found"], true);
    const incomplete = only(
      await kernel.request("is_complete_request", { code: "def x :=" }),
      "is_complete_reply",
    );
    assert.equal(incomplete.content["status"], "incomplete");
    const comms = only(await kernel.request("comm_info_request", {}), "comm_info_reply");
    assert.deepEqual(comms.content, { status: "ok", comms: {} });
    const closed = only(
      await kernel.request("comm_open", { comm_id: "c1", target_name: "x", data: {} }),
      "comm_close",
    );
    assert.equal(closed.content["comm_id"], "c1");
  });

  test("without cross-origin isolation the kernel explains what to configure", async () => {
    const { kernel } = track(await freshKernel(bundle, { isolated: false }));
    const info = only(await kernel.request("kernel_info_request"), "kernel_info_reply");
    assert.match(
      String(info.content["banner"]),
      /did not load: leanpyter cannot start: this page is not cross-origin isolated/,
    );
    const messages = await kernel.request("execute_request", { code: "" });
    const error = only(messages, "error");
    assert.equal(error.content["ename"], "KernelStartFailed");
    assert.match(String(error.content["evalue"]), /Cross-Origin-Embedder-Policy: require-corp/);
    assert.match(String(error.content["evalue"]), /allow="cross-origin-isolated"/);
    assert.equal(
      only(await kernel.request("is_complete_request", { code: "x" }), "is_complete_reply").content[
        "status"
      ],
      "unknown",
    );
  });

  test("a corrupt part of the binary stops the start with an integrity error", async () => {
    const site = await siteFor(bundle.dir);
    const part = bundle.manifest.files["leanpyter.wasm"]!.parts[1]!.path;
    const file = path.join(site.dir, "leanpyter", part);
    const bytes = await fs.readFile(file);
    bytes[0] = bytes[0]! ^ 0xff;
    await fs.writeFile(file, bytes);
    const kernel = startKernel(site);
    kernels.push(kernel);
    const ready = await kernel.session.ready;
    assert.ok(isProblem(ready));
    assert.match(
      ready.message,
      new RegExp(`integrity check failed for .*${part.replace(/\./g, "\\.")}`),
    );
  });

  test("a missing bundle explains the URL that failed", async () => {
    const site = await siteFor(bundle.dir);
    await fs.rm(path.join(site.dir, "leanpyter"), { recursive: true });
    const kernel = startKernel(site);
    kernels.push(kernel);
    const messages = await kernel.request("execute_request", { code: "" });
    assert.match(
      String(only(messages, "error").content["evalue"]),
      /could not fetch http:\/\/site\.test\/leanpyter\/leanpyter-bundle\.json: HTTP 404/,
    );
  });
});
