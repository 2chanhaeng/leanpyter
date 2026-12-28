/**
 * Runs real Lean in headless Firefox: builds a JupyterLite site with a real
 * bundle (`mise run web:build`) and this package's labextension, starts
 * `leanpyter` kernels through JupyterLab's service manager in the page, and
 * checks cells, errors, completion, hovers, `%env`, interrupts, restarts,
 * deep recursion, the download cache on a second visit, and the code cells
 * of the example notebooks.  Prints what it measured.
 *
 *     node test/e2e/lean.ts [--bundle <dir>] [--site <dir>] [--examples <dir>] [--firefox <path>]
 *
 * Without `--site` it builds the site in a temporary directory with the
 * `jupyter lite build` of _.venv_ (`uv sync`).  `mise run web:e2e` builds
 * what it needs and runs this.
 */
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs, promisify } from "node:util";
import { parseManifest, parsePackIndex, storedSize } from "../../src/bundle/format.ts";
import { tempDir } from "../support/bundle.ts";
import { DEFAULT_FIREFOX, withFirefox, type Page } from "./browser.ts";

/** How long the whole run may take, in milliseconds. */
const TIMEOUT_MS = 60 * 60 * 1000;

/** The package directory. */
const PACKAGE_DIR = new URL("../../", import.meta.url).pathname;

/** The repository's default bundle (`web/build.sh`) and example notebooks. */
const DEFAULT_BUNDLE = path.join(PACKAGE_DIR, "../.lake/build/wasm/bundle");
const DEFAULT_EXAMPLES = path.join(PACKAGE_DIR, "../examples/en");

/** `jupyter-lite.json` of the site: the test drives the app object. */
const LITE_CONFIG = JSON.stringify({ "jupyter-config-data": { exposeAppInBrowser: true } });

/** A kernel-checked `decide` that runs for about 20 s natively (`Tests/protocol/test_interrupt.py`). */
const SLOW_PROOF =
  "theorem slow : (List.range 200000).foldl (· + ·) 0 = 19999900000 := by decide +kernel";

/** The MIME type of the goals in `inspect_reply` (`Leanpyter/Service/Editing.lean`). */
const GOALS_MIME = "application/vnd.leanpyter.goals+json";

/** Imports `Init` from a cell's thread, whose file accesses are proxied to the worker's thread. */
const IMPORT_FROM_THREAD =
  "#eval show IO Unit from do\n" +
  "  let t ← IO.monoMsNow\n" +
  "  let env ← Lean.importModules #[{ module := `Init }] {}\n" +
  '  IO.println s!"{env.header.moduleNames.size} modules in {(← IO.monoMsNow) - t} ms"';

/** How long a request queued behind a failed one is watched for output. */
const QUEUED_WAIT_MS = 10_000;

/**
 * A tactic proof, for a hover with goals.  As in the editor, the cursor
 * before `omega` shows the goal it gets, and on `omega` the goals after it.
 */
const HOVER_CODE = "example (a b : Nat) (h : a < b) : a + 1 ≤ b := by\n  omega";

/** How long a probe cell may run before it is interrupted, in milliseconds. */
const PROBE_TIMEOUT_MS = 120_000;

/** Defines the function that the depth cells call, and calls it. */
const DEEP_DEFINITION =
  "def deep : Nat → Nat\n  | 0 => 0\n  | n + 1 => deep n + 1\n#eval deep 1000";

/** Runs after each cell that recursed too deeply: `deep` must still be defined. */
const AFTER_DEEP = "#eval deep 10";

/**
 * Cells that recurse deeper than WebAssembly's stacks allow, in the
 * interpreter, the kernel, and a tactic, with the error each must end in;
 * the runtime must survive them.
 */
const TOO_DEEP_CELLS: readonly (readonly [string, RegExp])[] = Object.freeze([
  ["#eval deep 100000", /deep recursion was detected at 'interpreter'/],
  ["#eval deep 1000000", /deep recursion was detected at 'interpreter'/],
  [
    "theorem big2 : (List.range 20000).foldl (· + ·) 0 = 199990000 := by decide +kernel",
    /\(kernel\) deep recursion detected/,
  ],
  [
    "example : (List.replicate 2000 1).sum = 2000 := by decide",
    /maximum recursion depth has been reached/,
  ],
]);

/** Cells whose depth grows with `n`, for measuring how deep a cell can go. */
const DEPTH_CELLS: readonly (readonly [string, (n: number) => string, number, number])[] =
  Object.freeze([
    ["#eval deep n", (n: number) => `#eval deep ${n}`, 1000, 100_000],
    [
      "decide +kernel on (List.range n).foldl",
      (n: number) =>
        `example : (List.range ${n}).foldl (· + ·) 0 = ${(n * (n - 1)) / 2} := by decide +kernel`,
      500,
      20_000,
    ],
  ]);

/**
 * Cells that probe other limits of the runtime: recursion in compiled code
 * and tactics, many threads, and files read from a cell's thread.  A cell
 * that kills the runtime or hangs gets a new kernel.
 */
const PROBE_CELLS = Object.freeze([
  "#eval (List.range 100000).foldr (· + ·) 0",
  "#eval (List.range 1000000).foldr (· + ·) 0",
  "example : (List.replicate 200 1).sum = 200 := by decide",
  "example : (List.range 100).sum = 4950 := by simp",
  "example : (List.range 1000).sum = 499500 := by simp",
  "example : (List.range 50).foldl (· + ·) 0 = 1225 := by decide +kernel",
  "example (a b c d e : Nat) (h1 : a < b) (h2 : b < c) (h3 : c < d) (h4 : d < e) : a + 4 ≤ e := by omega",
  "def sumTasks (n : Nat) (ms : UInt32) : IO Nat := do\n  let ts ← (List.range n).mapM fun i => IO.asTask (prio := .dedicated) (do IO.sleep ms; pure i)\n  let mut sum := 0\n  for t in ts do\n    sum := sum + (← IO.ofExcept (← IO.wait t))\n  return sum\n#eval sumTasks 8 100",
  "#eval sumTasks 32 200",
  '#eval show IO Unit from do\n  let t ← IO.monoMsNow\n  for _ in [0:20] do discard <| IO.FS.readBinFile "/lib/lean/Init/Prelude.olean"\n  IO.println s!"20 reads from the cell\'s thread: {(← IO.monoMsNow) - t} ms"',
] as const);

/** The page's side: helpers on `window.__e2e`, installed once per page load. */
const PRELUDE = String.raw`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; !window.jupyterapp; i++) { if (i > 600) throw new Error("no window.jupyterapp"); await sleep(100); }
  const app = window.jupyterapp;
  await app.started;
  const manager = app.serviceManager;
  await manager.ready;
  await manager.kernelspecs.refreshSpecs();
  const specs = manager.kernelspecs.specs.kernelspecs;
  const simplify = (m) => {
    const c = m.content;
    switch (m.header.msg_type) {
      case "stream": return { type: "stream", name: c.name, text: c.text };
      case "error": return { type: "error", ename: c.ename, evalue: c.evalue, traceback: c.traceback };
      case "display_data": case "update_display_data": case "execute_result":
        return { type: m.header.msg_type, text: (c.data || {})["text/plain"] };
      default: return { type: m.header.msg_type };
    }
  };
  const state = { kernel: undefined };
  const settle = async (future) => {
    try { const reply = await future.done; return { reply: reply.content, metadata: reply.metadata }; }
    catch (e) { return { rejected: String(e && e.message || e) }; }
  };
  const issue = (code, options) => {
    const outputs = [];
    const future = state.kernel.requestExecute({ code, ...(options || {}) });
    future.onIOPub = (m) => { if (m.header.msg_type !== "status") outputs.push(simplify(m)); };
    return { future, outputs };
  };
  window.__e2e = {
    info: () => ({ isolated: crossOriginIsolated, specs: Object.keys(specs), spec: specs.leanpyter }),
    start: async () => {
      const t = performance.now();
      state.kernel = await manager.kernels.startNew({ name: "leanpyter" });
      const banner = (await state.kernel.info).banner;
      return { banner, ms: performance.now() - t };
    },
    run: async (code, options) => {
      const t = performance.now();
      const { future, outputs } = issue(code, options);
      return { ...(await settle(future)), outputs, ms: performance.now() - t };
    },
    // JupyterLite drops the requests queued behind a failed one without settling their futures.
    queued: async (codes, waitMs) => {
      const issued = codes.map((code) => issue(code));
      const results = [];
      for (const { future, outputs } of issued) {
        const settled = await Promise.race([settle(future), sleep(waitMs).then(() => ({ unsettled: true }))]);
        results.push({ ...settled, outputs });
      }
      return results;
    },
    // Runs a cell; interrupts it after ms milliseconds, and restarts the kernel if it still does not answer.
    runWithin: async (code, ms) => {
      const t = performance.now();
      const { future, outputs } = issue(code);
      const timeout = (wait) => sleep(wait).then(() => undefined);
      let result = await Promise.race([settle(future), timeout(ms)]);
      if (result !== undefined) return { ...result, outputs, ms: performance.now() - t };
      await state.kernel.interrupt();
      result = await Promise.race([settle(future), timeout(10000)]);
      if (result !== undefined) return { ...result, outputs, ms: performance.now() - t, interrupted: true };
      await state.kernel.restart();
      return { hung: true, outputs, ms: performance.now() - t };
    },
    interruptAfter: async (code, ms) => {
      const t = performance.now();
      const { future, outputs } = issue(code);
      await sleep(ms);
      const interruptedAt = performance.now() - t;
      await state.kernel.interrupt();
      const result = await settle(future);
      return { ...result, outputs, interruptedAt, ms: performance.now() - t };
    },
    complete: async (code, cursor_pos) => (await state.kernel.requestComplete({ code, cursor_pos })).content,
    inspect: async (code, cursor_pos) =>
      (await state.kernel.requestInspect({ code, cursor_pos, detail_level: 0 })).content,
    restart: async () => {
      const t = performance.now();
      await state.kernel.restart();
      return { ms: performance.now() - t };
    },
    shutdown: async () => { await state.kernel.shutdown(); return {}; },
    cache: async () => {
      const names = await caches.keys();
      const parts = names.includes("leanpyter-parts-v1")
        ? (await (await caches.open("leanpyter-parts-v1")).keys()).length : 0;
      return { names, parts };
    },
  };
  return window.__e2e.info();
})().then(JSON.stringify)`;

/** Calls a helper of the page with JSON arguments. */
const call = async (page: Page, name: string, ...args: readonly unknown[]): Promise<any> =>
  page.evaluate(
    `window.__e2e.${name}(${args.map((a) => JSON.stringify(a)).join(", ")}).then(JSON.stringify)`,
  );

/** A cell's outputs, for reading. */
interface Output {
  readonly type: string;
  readonly name?: string;
  readonly text?: string;
  readonly ename?: string;
  readonly evalue?: string;
}

/** What a cell produced. */
interface Run {
  readonly reply?: { readonly status: string; readonly ename?: string; readonly evalue?: string };
  readonly metadata?: { readonly leanpyter?: { readonly heapUsedBytes?: number } };
  readonly rejected?: string;
  readonly outputs: readonly Output[];
  readonly ms: number;
}

/** The text a cell wrote to a stream. */
const streamText = (run: Run, name = "stdout"): string =>
  run.outputs
    .filter((o) => o.type === "stream" && o.name === name)
    .map((o) => o.text ?? "")
    .join("");

/** The download times that a cell's progress display reported, e.g. `Init: 2.1 s`. */
const loadTimes = (run: Run): string =>
  run.outputs
    .flatMap((o) => {
      const match = /^leanpyter: loaded (.*) \(([\d.]+ MiB)\) in ([\d.]+) s/.exec(o.text ?? "");
      return match === null ? [] : [`${match[1]} (${match[2]}): ${match[3]} s`];
    })
    .join(", ");

/** A short account of a cell's result. */
const summary = (run: Run): string => {
  if (run.rejected !== undefined) return `rejected: ${run.rejected}`;
  const status = run.reply?.status ?? "?";
  const error = run.outputs.find((o) => o.type === "error");
  const text = streamText(run).trim().slice(0, 160);
  return error === undefined
    ? `${status}${text === "" ? "" : `: ${text}`}`
    : `${status} ${error.ename}: ${(error.evalue ?? "").split("\n")[0]!.slice(0, 200)}`;
};

/** Mebibytes, rounded. */
const mib = (bytes: number | undefined): string =>
  bytes === undefined ? "?" : `${(bytes / 2 ** 20).toFixed(1)} MiB`;

/** Seconds of milliseconds. */
const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;

const results: { name: string; ok: boolean; detail: string }[] = [];
const measurements: [string, string][] = [];

/** Records a check. */
const check = (name: string, ok: boolean, detail: string): void => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
};

/** Records a measurement. */
const measure = (name: string, value: string): void => {
  measurements.push([name, value]);
  console.log(`measure ${name}: ${value}`);
};

/** Resident memory of a process and its descendants, in bytes, from `ps`. */
const treeRss = async (root: number): Promise<number> => {
  const { stdout } = await promisify(execFile)("ps", ["-axo", "pid=,ppid=,rss="]);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number) as [number, number, number]);
  const inTree = (pid: number): boolean => {
    for (let p = pid, i = 0; p > 1 && i < 64; i++) {
      if (p === root) return true;
      p = rows.find(([q]) => q === p)?.[1] ?? 0;
    }
    return false;
  };
  return rows.filter(([pid]) => inTree(pid)).reduce((sum, [, , rss]) => sum + rss * 1024, 0);
};

/** Builds a site holding the bundle with `jupyter lite build`. */
const buildSite = async (bundle: string): Promise<string> => {
  const dir = await tempDir("lite");
  await fs.writeFile(path.join(dir, "jupyter-lite.json"), LITE_CONFIG);
  const jupyter = path.join(PACKAGE_DIR, ".venv/bin/jupyter");
  const output = path.join(dir, "_output");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      jupyter,
      ["lite", "build", `--LeanpyterAddon.bundle_dir=${bundle}`, "--output-dir", output],
      { cwd: dir, stdio: ["ignore", "inherit", "inherit"] },
    );
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`jupyter lite build exited with ${code}`)),
    );
  });
  return output;
};

/** Records the bundle's sizes. */
const measureBundle = async (bundle: string): Promise<void> => {
  const manifest = parseManifest(
    JSON.parse(await fs.readFile(path.join(bundle, "leanpyter-bundle.json"), "utf8")),
  );
  const wasm = manifest.files[manifest.wasm]!;
  measure("bundle: wasm", `${mib(storedSize(wasm))} stored, ${mib(wasm.size)} decoded`);
  const entry = manifest.files[manifest.entry]!;
  measure("bundle: entry module", mib(entry.size));
  const index = parsePackIndex(
    JSON.parse(await fs.readFile(path.join(bundle, manifest.packIndex!), "utf8")),
  );
  Object.entries(index.packs).forEach(([name, pack]) =>
    measure(
      `bundle: pack ${name}`,
      `${mib(storedSize(pack))} stored in ${pack.parts.length} parts, ${mib(pack.size)} decoded, ${pack.files.length} files`,
    ),
  );
};

/**
 * Cells of the example notebooks, by file and position from 1, whose outputs
 * differ from the stored ones by design, with the reason.
 */
const EXPECTED_DIFFERENCES: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  "00-tutorial.ipynb": {
    36: "imports leanpyter's own modules, which the bundle does not have",
    37: "%env keeps 8 environments in the browser (snapshotLimit) and 32 natively",
  },
};

/** The code cells of a notebook with the text of their stored outputs. */
const notebookCells = async (
  file: string,
): Promise<readonly { readonly code: string; readonly expected: string }[]> => {
  const notebook = JSON.parse(await fs.readFile(file, "utf8")) as {
    cells: { cell_type: string; source: string | string[]; outputs?: Record<string, any>[] }[];
  };
  const text = (s: string | string[] | undefined): string =>
    Array.isArray(s) ? s.join("") : (s ?? "");
  return notebook.cells
    .filter((c) => c.cell_type === "code")
    .map((c) => ({
      code: text(c.source),
      expected: (c.outputs ?? [])
        .map((o) =>
          o["output_type"] === "stream"
            ? `${o["name"]}: ${text(o["text"])}`
            : o["output_type"] === "error"
              ? `error ${o["ename"]}: ${o["evalue"]}`
              : `${o["output_type"]}`,
        )
        .join(""),
    }));
};

/** A run's outputs as `notebookCells` writes the stored ones; progress displays are left out. */
const outputText = (run: Run): string =>
  run.outputs
    .filter((o) => o.type === "stream" || o.type === "error")
    .map((o) =>
      o.type === "stream" ? `${o.name}: ${o.text ?? ""}` : `error ${o.ename}: ${o.evalue}`,
    )
    .join("");

/** A probe cell's run, with how it ended. */
interface Probe extends Run {
  readonly how: string;
  /** Whether the runtime stopped or hung, so that the kernel was restarted. */
  readonly died: boolean;
}

/** Runs a cell that may hang or stop the runtime, restarting the kernel if it does. */
const probe = async (page: Page, code: string): Promise<Probe> => {
  const run = (await call(page, "runWithin", code, PROBE_TIMEOUT_MS)) as Run & {
    hung?: boolean;
    interrupted?: boolean;
  };
  const died = run.hung === true || run.reply?.ename === "KernelDied";
  if (died && !run.hung) await call(page, "restart");
  const how = run.hung
    ? "no answer, even after an interrupt; restarted"
    : `${run.interrupted ? "interrupted after the timeout: " : ""}${summary(run)}`;
  return { ...run, how, died };
};

/**
 * The largest `n` between `low` and `high`, to within 5 %, for which
 * `cell(n)` runs without an error, by bisection; `deep` must be defined.
 */
const deepest = async (
  page: Page,
  cell: (n: number) => string,
  low: number,
  high: number,
): Promise<string> => {
  const failures = new Map<number, string>();
  const runs = async (n: number): Promise<boolean> => {
    const run = await probe(page, cell(n));
    if (run.died) await call(page, "run", DEEP_DEFINITION);
    const ok = run.reply?.status === "ok" && run.outputs.every((o) => o.type !== "error");
    if (!ok) failures.set(n, run.how.slice(0, 120));
    return ok;
  };
  if (!(await runs(low))) return `below ${low} (${low}: ${failures.get(low)})`;
  if (await runs(high)) return `${high} or more`;
  let [good, bad] = [low, high];
  while (bad - good > good / 20) {
    const middle = Math.round((good + bad) / 2);
    if (await runs(middle)) good = middle;
    else bad = middle;
  }
  return `${good} (${bad}: ${failures.get(bad)})`;
};

/** Runs the code cells of the example notebooks, each notebook on a restarted kernel. */
const runExamples = async (page: Page, dir: string): Promise<void> => {
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".ipynb")).sort();
  for (const file of files) {
    await call(page, "restart");
    const cells = await notebookCells(path.join(dir, file));
    let same = 0;
    let unexpected = 0;
    for (const [i, cell] of cells.entries()) {
      const run = (await call(page, "run", cell.code)) as Run;
      const actual = outputText(run);
      // Stream outputs are joined, so streams that the native kernel split compare equal.
      const equal =
        actual.replace(/(stdout|stderr): /g, "") ===
        cell.expected.replace(/(stdout|stderr): /g, "");
      const reason = EXPECTED_DIFFERENCES[file]?.[i + 1];
      if (equal) same++;
      else {
        if (reason === undefined) unexpected++;
        console.log(`  ${file} cell ${i + 1} (${seconds(run.ms)}): ${summary(run)}`);
        console.log(`    ${reason === undefined ? "unexpected" : `expected: ${reason}`}`);
        console.log(`    stored: ${JSON.stringify(cell.expected.slice(0, 300))}`);
        console.log(`    actual: ${JSON.stringify(actual.slice(0, 300))}`);
      }
    }
    check(
      `example ${file}`,
      unexpected === 0,
      `${same} of ${cells.length} cells as stored, ${unexpected} unexpected differences`,
    );
  }
};

const { values } = parseArgs({
  options: {
    bundle: { type: "string", default: DEFAULT_BUNDLE },
    site: { type: "string" },
    examples: { type: "string", default: DEFAULT_EXAMPLES },
    firefox: { type: "string", default: DEFAULT_FIREFOX },
  },
});

await measureBundle(values.bundle);
const site = values.site ?? (await buildSite(path.resolve(values.bundle)));

await withFirefox({ site, firefox: values.firefox, timeoutMs: TIMEOUT_MS }, async (page) => {
  const info = (await page.evaluate(PRELUDE)) as Record<string, any>;
  check("cross-origin isolated", info["isolated"] === true, String(info["isolated"]));
  check("kernelspec", info["spec"]?.display_name === "Lean 4", JSON.stringify(info["specs"]));

  measure("Firefox resident memory before the kernel starts", mib(await treeRss(page.pid)));
  const started = await call(page, "start");
  check("banner", /Lean 4\.36\.0, githash [0-9a-f]{40}/.test(started.banner), started.banner);
  const first = (await call(page, "run", "#eval 1 + 1")) as Run;
  check("#eval 1 + 1", streamText(first) === "2\n", summary(first));
  measure("first visit: kernel start to kernel_info", seconds(started.ms));
  measure("first visit: first cell (boot, Init download, import)", seconds(first.ms));
  measure("first visit: downloads of the first cell", loadTimes(first));
  measure("Firefox resident memory after import Init", mib(await treeRss(page.pid)));
  measure("heap after import Init", mib(first.metadata?.leanpyter?.heapUsedBytes));

  const lean = (await call(page, "run", "import Lean\n#eval Lean.versionString")) as Run;
  check("import Lean", streamText(lean) === '"4.37.1"\n', summary(lean));
  measure("import Lean cell (download of Std and Lean, import)", seconds(lean.ms));
  measure("import Lean cell: downloads", loadTimes(lean));
  measure("heap after import Lean", mib(lean.metadata?.leanpyter?.heapUsedBytes));
  const again = (await call(page, "run", "import Lean\n#eval 3")) as Run;
  check("import Lean again (shared)", streamText(again) === "3\n", summary(again));
  measure("import Lean again", seconds(again.ms));
  measure("Firefox resident memory after import Lean", mib(await treeRss(page.pid)));
  const fromThread = (await call(page, "run", IMPORT_FROM_THREAD)) as Run;
  measure("import Init on a cell's thread (files through proxying)", summary(fromThread));

  const proofs = (await call(
    page,
    "run",
    "theorem t1 (a b : Nat) : a + b = b + a := by omega\n" +
      "theorem t2 : 2 ^ 10 = 1024 := by decide\n" +
      "theorem t3 (xs : List Nat) : (xs ++ []).length = xs.length := by simp\n" +
      "#print axioms t1",
  )) as Run;
  check(
    "simp, omega, decide",
    proofs.reply?.status === "ok" && proofs.outputs.every((o) => o.type !== "error"),
    summary(proofs),
  );

  const [failed, queued] = (await call(
    page,
    "queued",
    ['#eval (1 : Nat) + "a"', "#eval 4"],
    QUEUED_WAIT_MS,
  )) as (Run & { unsettled?: boolean })[];
  const error = failed!.outputs.find((o) => o.type === "error");
  check(
    "error with position",
    failed!.reply?.status === "error" && /^1:\d+: error/.test(error?.evalue ?? ""),
    summary(failed!),
  );
  check(
    "queued cell aborted",
    queued!.reply?.status === "aborted" ||
      (queued!.unsettled === true && queued!.outputs.length === 0),
    queued!.unsettled === true
      ? `not run, no reply after ${seconds(QUEUED_WAIT_MS)}: ${JSON.stringify(queued!.outputs)}`
      : summary(queued!),
  );

  const completion = await call(page, "complete", "#eval Nat.suc", 13);
  check(
    "completion",
    completion.status === "ok" && completion.matches.some((m: string) => m.includes("succ")),
    JSON.stringify(completion.matches?.slice(0, 5)),
  );
  const hover = await call(page, "inspect", HOVER_CODE, HOVER_CODE.indexOf("omega") - 1);
  const goals = JSON.stringify(hover.data?.[GOALS_MIME] ?? null);
  check(
    "hover with goals",
    hover.found === true && goals.includes("a + 1 ≤ b"),
    `${goals.slice(0, 200)}; text: ${JSON.stringify(hover.data?.["text/plain"] ?? hover).slice(-200)}`,
  );

  const env = (await call(page, "run", "%env")) as Run;
  check("%env", /stored environments/.test(streamText(env)), summary(env));

  const interrupted = (await call(page, "interruptAfter", SLOW_PROOF, 3000)) as Run & {
    interruptedAt: number;
  };
  check(
    "interrupt a long decide",
    interrupted.reply?.ename === "Interrupted",
    `${summary(interrupted)} after ${seconds(interrupted.ms)}`,
  );
  measure(
    "interrupt: from the interrupt to the reply",
    seconds(interrupted.ms - interrupted.interruptedAt),
  );
  const after = (await call(page, "run", "#eval 5")) as Run;
  check("a cell after the interrupt", streamText(after) === "5\n", summary(after));

  const restart = await call(page, "restart");
  const restarted = (await call(page, "run", "#eval 6")) as Run;
  check("restart", streamText(restarted) === "6\n", summary(restarted));
  measure("restart, then first cell", `${seconds(restart.ms)} + ${seconds(restarted.ms)}`);

  const defined = (await call(page, "run", DEEP_DEFINITION)) as Run;
  check("def deep, #eval deep 1000", streamText(defined) === "1000\n", summary(defined));
  for (const [code, expected] of TOO_DEEP_CELLS) {
    const run = await probe(page, code);
    const evalue = run.outputs.find((o) => o.type === "error")?.evalue ?? "";
    check(
      `too deep: ${code.split("\n").at(-1)}`,
      run.reply?.ename === "LeanError" && expected.test(evalue),
      `${summary(run)} (${seconds(run.ms)})`,
    );
    if (run.died) await call(page, "run", DEEP_DEFINITION);
    const next = (await call(page, "run", AFTER_DEEP)) as Run;
    check(`the cell after it`, streamText(next) === "10\n", summary(next));
  }
  for (const [name, cell, low, high] of DEPTH_CELLS) {
    measure(`deepest ${name} that runs`, await deepest(page, cell, low, high));
  }
  for (const code of PROBE_CELLS) {
    const run = await probe(page, code);
    console.log(
      `probe (${seconds(run.ms)}) ${JSON.stringify(code.split("\n").at(-1))}: ${run.how}`,
    );
  }

  await runExamples(page, values.examples);
  await call(page, "shutdown");

  const cacheBefore = await call(page, "cache");
  await page.reload();
  await page.evaluate(PRELUDE);
  const second = await call(page, "start");
  const secondRun = (await call(page, "run", "#eval 7")) as Run;
  check("second visit", streamText(secondRun) === "7\n", summary(secondRun));
  check("parts are cached", cacheBefore.parts > 0, JSON.stringify(cacheBefore));
  measure(
    "second visit: kernel start, first cell",
    `${seconds(second.ms)}, ${seconds(secondRun.ms)} (${loadTimes(secondRun)})`,
  );
  await call(page, "shutdown");
});

console.log("\nmeasurements:");
measurements.forEach(([name, value]) => console.log(`  ${name}: ${value}`));
const failures = results.filter((r) => !r.ok);
console.log(`\n${results.length - failures.length} of ${results.length} checks passed`);
failures.forEach((f) => console.log(`  failed: ${f.name}: ${f.detail}`));
process.exitCode = failures.length === 0 ? 0 : 1;
