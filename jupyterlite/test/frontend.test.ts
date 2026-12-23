import * as assert from "node:assert/strict";
import { suite, test } from "node:test";
import { libraryOf } from "../src/bundle/packs.ts";
import { kernelInfoContent, librariesFor, problemFields } from "../src/core.ts";
import { headerImports, headerLibraries, withoutComments, withoutMagic } from "../src/imports.ts";
import { routeInterrupts } from "../src/interrupts.ts";
import { isolationProblem } from "../src/isolation.ts";
import {
  executeInput,
  executeReply,
  missingModule,
  parseCallReply,
  parseOutput,
  replyType,
  status,
  type Request,
} from "../src/messages.ts";
import { listNames, progressText, throttle } from "../src/progress.ts";
import { failedSession } from "../src/session.ts";
import {
  bundleUrlProblem,
  DEFAULT_SEARCH_PATH,
  directoryUrl,
  PLUGIN_ID,
  pluginSettings,
  readSettings,
} from "../src/settings.ts";
import { VERSION } from "../src/version.ts";
import packageJson from "../package.json" with { type: "json" };

/** A request to answer. */
const request: Request = Object.freeze({
  header: {
    msg_id: "m1",
    msg_type: "execute_request",
    session: "s1",
    username: "u",
    date: "d",
    version: "5.3",
  },
  content: { code: "x" },
});

suite("messages", () => {
  test("messages answer their request in its session", () => {
    const m = executeInput(request, "#eval 1", 3);
    assert.equal(m.channel, "iopub");
    assert.equal(m.header.msg_type, "execute_input");
    assert.equal(m.header.session, "s1");
    assert.equal(m.header.version, "5.3");
    assert.deepEqual(m.parent_header, request.header);
    assert.deepEqual(m.content, { code: "#eval 1", execution_count: 3 });
    assert.notEqual(m.header.msg_id, executeInput(request, "", 1).header.msg_id);
  });

  test("execute replies carry metadata on the shell channel", () => {
    const m = executeReply(request, { status: "ok" }, { leanpyter: { diagnostics: [] } });
    assert.equal(m.channel, "shell");
    assert.deepEqual(m.metadata, { leanpyter: { diagnostics: [] } });
    assert.equal(status(request, "idle").content["execution_state"], "idle");
    assert.equal(replyType("complete_request"), "complete_reply");
  });

  test("outputs of leanpyterEmit are read", () => {
    assert.deepEqual(parseOutput('{"type":"stream","name":"stdout","text":"1\\n"}'), {
      type: "stream",
      name: "stdout",
      text: "1\n",
    });
    assert.deepEqual(
      parseOutput('{"type":"error","ename":"LeanError","evalue":"e","traceback":["e"]}'),
      {
        type: "error",
        ename: "LeanError",
        evalue: "e",
        traceback: ["e"],
      },
    );
    assert.equal(parseOutput('{"type":"stream","name":"other","text":""}'), undefined);
    assert.equal(parseOutput("not json"), undefined);
  });

  test("replies of leanpyter_web_call are read", () => {
    assert.deepEqual(parseCallReply('{"content":{"status":"ok"},"metadata":{"a":1}}'), {
      ok: true,
      content: { status: "ok" },
      metadata: { a: 1 },
    });
    assert.deepEqual(parseCallReply('{"content":{"status":"ok"}}'), {
      ok: true,
      content: { status: "ok" },
      metadata: {},
    });
    assert.deepEqual(parseCallReply('{"kernelError":"see the console"}'), {
      ok: false,
      error: "see the console",
    });
    assert.equal(parseCallReply("{").ok, false);
  });

  test("missingModule is read from metadata.leanpyter", () => {
    assert.equal(missingModule({ leanpyter: { missingModule: "Mathlib.Data" } }), "Mathlib.Data");
    assert.equal(missingModule({ leanpyter: {} }), undefined);
    assert.equal(missingModule({}), undefined);
  });
});

suite("imports", () => {
  test("a magic line is blanked", () => {
    assert.equal(withoutMagic("\n%env 3\nimport Lean"), "\n\nimport Lean");
    assert.equal(withoutMagic("import Lean"), "import Lean");
  });

  test("comments are blanked, also nested ones", () => {
    assert.equal(withoutComments("a -- b\nc").replace(/\s+/g, " "), "a c");
    assert.equal(withoutComments("a /- b /- c -/ d -/ e").replace(/\s+/g, " "), "a e");
    assert.equal(withoutComments("/-- doc -/ x").trim(), "x");
  });

  test("header imports are read up to the first command", () => {
    const code = [
      "%reset",
      "module",
      "-- comment",
      "public import Lean.Elab",
      "meta import all «Foo.Bar».Baz",
      "/- block -/ import Std.Data.HashMap",
      "def x := 1",
      "import Ignored",
    ].join("\n");
    assert.deepEqual(headerImports(code), ["Lean.Elab", "«Foo.Bar».Baz", "Std.Data.HashMap"]);
    assert.deepEqual(headerLibraries(code), ["Lean", "Foo.Bar", "Std"]);
    assert.deepEqual(headerLibraries("#eval 1"), []);
    assert.deepEqual(headerLibraries("prelude\nimport Init.Core"), ["Init"]);
  });

  test("libraries are the first component of a module", () => {
    assert.equal(libraryOf("Mathlib.Data.Nat"), "Mathlib");
    assert.equal(libraryOf("«a.b».c"), "a.b");
    assert.equal(libraryOf("Init"), "Init");
  });

  test("an execution needs Init and the closure of its imports", () => {
    const packs = new Map([
      ["Init", { name: "Init", requires: [], storedBytes: 1, size: 1 }],
      ["Std", { name: "Std", requires: ["Init"], storedBytes: 1, size: 1 }],
      ["Lean", { name: "Lean", requires: ["Std", "Init"], storedBytes: 1, size: 1 }],
    ]);
    assert.deepEqual(librariesFor(packs, ["Init"], "import Lean"), ["Init", "Std", "Lean"]);
    assert.deepEqual(librariesFor(packs, ["Init"], "import Mathlib"), ["Init"]);
  });
});

suite("settings", () => {
  test("defaults put the bundle below the site", () => {
    const s = readSettings(undefined, "https://example.org/lite/");
    assert.equal(s.bundleUrl, "https://example.org/lite/leanpyter/");
    assert.deepEqual(s.preload, ["Init"]);
    assert.equal(s.useCache, true);
    assert.deepEqual(s.init, { searchPath: DEFAULT_SEARCH_PATH });
  });

  test("settings override defaults and pass Lean's settings through", () => {
    const s = readSettings(
      {
        bundleUrl: "/builds/lean-4.36",
        preload: [],
        cache: false,
        searchPath: "/olean",
        memoryWarnBytes: 1000,
        snapshotLimit: 4,
      },
      "https://example.org/lite/",
    );
    assert.equal(s.bundleUrl, "https://example.org/builds/lean-4.36/");
    assert.deepEqual(s.preload, []);
    assert.equal(s.useCache, false);
    assert.deepEqual(s.init, { searchPath: "/olean", snapshotLimit: 4, memoryWarnBytes: 1000 });
  });

  test("invalid settings are named", () => {
    assert.throws(
      () => readSettings({ bundleUrl: 3 }, "https://example.org/"),
      /'bundleUrl' must be a string/,
    );
    assert.throws(
      () => readSettings({ memoryLimitBytes: -1 }, "https://example.org/"),
      /'memoryLimitBytes' must be a non-negative integer/,
    );
    assert.throws(() => readSettings([], "https://example.org/"), /must be an object/);
  });

  test("the plugin's entry is taken from litePluginSettings", () => {
    assert.deepEqual(pluginSettings(JSON.stringify({ [PLUGIN_ID]: { cache: false }, other: {} })), {
      cache: false,
    });
    assert.equal(pluginSettings(""), undefined);
  });

  test("directory URLs end in a slash", () => {
    assert.equal(directoryUrl("b", "https://x.org/a/"), "https://x.org/a/b/");
    assert.equal(directoryUrl("https://y.org/c/", "https://x.org/"), "https://y.org/c/");
  });

  test("a bundle on another origin is refused with the reason", () => {
    assert.equal(bundleUrlProblem("https://x.org/leanpyter/", "https://x.org"), undefined);
    assert.match(
      bundleUrlProblem("https://github.com/o/r/releases/download/v1/", "https://x.org") ?? "",
      /not on this site's origin .* GitHub release URL cannot work/,
    );
  });
});

suite("kernel info and problems", () => {
  test("the version matches package.json", () => {
    assert.equal(VERSION, packageJson.version);
  });

  test("the banner names the Lean build, or why it is missing", () => {
    const info = kernelInfoContent({ lean: { version: "4.36.0", githash: "abc" }, packs: [] });
    assert.equal(info["banner"], `leanpyter ${VERSION} in the browser (Lean 4.36.0, githash abc)`);
    assert.equal((info["language_info"] as Record<string, unknown>)["version"], "4.36.0");
    const failed = kernelInfoContent({ kind: "failed", message: "no manifest" });
    assert.match(String(failed["banner"]), /did not load: no manifest/);
  });

  test("a dead runtime advises a restart", () => {
    const fields = problemFields({
      kind: "died",
      message: "The Lean runtime stopped: it aborted (OOM)",
    });
    assert.equal(fields.ename, "KernelDied");
    assert.match(fields.evalue, /Restart the kernel/);
    assert.equal(problemFields({ kind: "failed", message: "x" }).ename, "KernelStartFailed");
  });

  test("isolation needs crossOriginIsolated and SharedArrayBuffer", () => {
    assert.equal(isolationProblem({ crossOriginIsolated: true, SharedArrayBuffer }), undefined);
    assert.match(
      isolationProblem({ crossOriginIsolated: false, SharedArrayBuffer }) ?? "",
      /Cross-Origin-Opener-Policy: same-origin/,
    );
    assert.notEqual(isolationProblem({ crossOriginIsolated: true }), undefined);
  });

  test("a failed session answers every request with its problem", async () => {
    const session = failedSession("nope");
    assert.deepEqual(await session.ready, { kind: "failed", message: "nope" });
    assert.deepEqual(await session.call("execute", "{}", () => undefined), {
      kind: "failed",
      message: "nope",
    });
    assert.equal(session.interrupt(), false);
  });
});

suite("interrupt routing", () => {
  test("the client's interrupt reaches the kernel before cancelling the queue", async () => {
    const calls: string[] = [];
    const client = {
      interrupt: async (id: string) => {
        calls.push(`queue ${id}`);
      },
    };
    routeInterrupts(client, (id) => calls.push(`flag ${id}`));
    await client.interrupt("k1");
    assert.deepEqual(calls, ["flag k1", "queue k1"]);
  });
});

suite("progress", () => {
  test("progress reads as MiB and percent", () => {
    assert.equal(
      progressText("Init", { doneBytes: 1048576, totalBytes: 4194304 }),
      "leanpyter: loading Init: 1.0 MiB of 4.0 MiB (25%)",
    );
    assert.equal(listNames(["A", "B", "C"]), "A, B, and C");
    assert.equal(listNames(["A", "B"]), "A and B");
  });

  test("throttled calls run at most once per interval, except final ones", () => {
    let t = 0;
    const seen: number[] = [];
    const f = throttle(
      100,
      () => t,
      (n: number) => seen.push(n),
    );
    f(false, 1);
    t = 50;
    f(false, 2);
    f(true, 3);
    t = 120;
    f(false, 4);
    t = 160;
    f(false, 5);
    assert.deepEqual(seen, [1, 3, 5]);
  });
});
