/**
 * The worker's side of the kernel, independent of how messages arrive:
 * loads and checks the bundle, boots Lean, runs calls, and unpacks packs.
 *
 * Calls run synchronously, as `leanpyter_web_call` blocks this thread until
 * the request is done, so outputs and the reply are posted in order.  Packs
 * load asynchronously between calls, one at a time, and each is written to
 * the file system in one synchronous step once all its files are checked.
 */
import {
  MANIFEST_NAME,
  parseManifest,
  parsePackIndex,
  storedSize,
  withRequirements,
  type BundleFile,
  type Manifest,
  type PackIndex,
} from "../bundle/format.ts";
import {
  checkIntegrity,
  fetchBytes,
  loadStored,
  type Fetcher,
  type Log,
  type Store,
} from "../bundle/fetcher.ts";
import { verifyPackFiles, writePack } from "../bundle/packs.ts";
import { messageOf, parseObject, readString } from "../json.ts";
import { throttle } from "../progress.ts";
import type {
  BundleInfo,
  CallKind,
  FromWorker,
  InitSettings,
  PackSummary,
  Target,
  ToWorker,
} from "../protocol.ts";
import {
  callWithStrings,
  describeFailure,
  sharedMemory,
  type LeanpyterModule,
  type ModuleArguments,
  type ModuleFactory,
} from "./emscripten.ts";
import { deferred } from "../deferred.ts";

/** How many lines of the runtime's stderr a death report quotes. */
const STDERR_TAIL_LINES = 12;

/** How often progress is posted while bytes arrive, in milliseconds. */
const PROGRESS_INTERVAL_MS = 100;

/**
 * Bytes of memory an import takes per byte of the files it reads: about 1.42
 * for `Init` and for `Lean` when measured (_../README.md_), with a margin.
 */
const IMPORT_GROWTH = 1.5;

/** What the engine needs from its environment. */
export interface EngineDeps {
  readonly post: (message: FromWorker) => void;
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Opens the download cache; only called when caching is enabled. */
  readonly openStore: () => Promise<Store>;
  readonly noStore: () => Store;
  /** Imports the bundle's entry module and returns its default export. */
  readonly importFactory: (url: string) => Promise<ModuleFactory>;
  readonly isolationProblem: () => string | undefined;
  readonly pageOrigin: string | undefined;
  readonly log: Log;
  readonly now: () => number;
}

/** The booted runtime. */
interface Runtime {
  readonly module: LeanpyterModule;
  readonly searchPath: string;
}

/** The loaded bundle. */
interface Bundle {
  readonly fetcher: Fetcher;
  readonly index: PackIndex | undefined;
  readonly indexUrl: URL;
}

/** The pack index of a bundle without packs. */
const emptyIndex = (manifest: Manifest): PackIndex => ({
  format: manifest.format,
  lean: manifest.lean,
  packs: {},
});

/** What the page needs to know about each pack. */
export const summarize = (index: PackIndex | undefined): readonly PackSummary[] =>
  Object.entries(index?.packs ?? {}).map(([name, pack]) => ({
    name,
    requires: pack.requires,
    storedBytes: storedSize(pack),
    size: pack.size,
  }));

/** The reply of `leanpyter_web_call_init`: the Lean version and githash. */
export const parseInitReply = (
  text: string,
): { readonly lean: string; readonly githash: string } => {
  const reply = parseObject(text, "leanpyter_web_call_init");
  if (typeof reply["kernelError"] === "string")
    throw new Error(`Lean did not start: ${reply["kernelError"]}`);
  return {
    lean: readString(reply, "lean", "leanpyter_web_call_init"),
    githash: readString(reply, "githash", "leanpyter_web_call_init"),
  };
};

/**
 * The room an import must find when the settings do not say: the files of the
 * largest library together with the libraries it requires, grown by
 * `IMPORT_GROWTH`, or `undefined` for Lean's default when there are no packs.
 */
export const importReserve = (index: PackIndex): number | undefined => {
  const sizes = Object.keys(index.packs).map((name) =>
    withRequirements(index.packs, [name]).reduce((sum, n) => sum + index.packs[n]!.size, 0),
  );
  return sizes.length === 0 ? undefined : Math.ceil(Math.max(...sizes) * IMPORT_GROWTH);
};

/** The settings for Lean, with the import reserve of the packs unless they give one. */
export const initSettings = (init: InitSettings, index: PackIndex | undefined): InitSettings => {
  const reserve = index === undefined ? undefined : importReserve(index);
  return init.importReserveBytes !== undefined || reserve === undefined
    ? init
    : { ...init, importReserveBytes: reserve };
};

/** A death report with the runtime's last stderr lines. */
export const withStderr = (message: string, stderr: readonly string[]): string =>
  stderr.length === 0 ? message : `${message}\nLast output of the runtime:\n${stderr.join("\n")}`;

/** Creates an engine; feed it every message the page sends. */
export const createEngine = (deps: EngineDeps): ((message: ToWorker) => void) => {
  const stderr: string[] = [];
  const loaded = new Set<string>();
  const booted = deferred<boolean>();
  let bundle: Bundle | undefined;
  let runtime: Runtime | undefined;
  let dead = false;
  let loading: Promise<unknown> = booted.promise;

  const post = deps.post;

  const die = (message: string): void => {
    if (dead) return;
    dead = true;
    post({ type: "died", message: withStderr(`The Lean runtime stopped: ${message}`, stderr) });
  };

  const progressPoster = (target: Target): ((doneBytes: number, totalBytes: number) => void) => {
    const send = throttle(PROGRESS_INTERVAL_MS, deps.now, (doneBytes: number, totalBytes: number) =>
      post({ type: "progress", target, doneBytes, totalBytes }),
    );
    return (doneBytes, totalBytes) => send(doneBytes === totalBytes, doneBytes, totalBytes);
  };

  /** Loads a bundle file and checks its decoded content. */
  const loadFile = async (
    fetcher: Fetcher,
    base: URL,
    manifest: Manifest,
    name: string,
    onProgress?: (done: number, total: number) => void,
  ): Promise<Uint8Array<ArrayBuffer>> => {
    const file: BundleFile = manifest.files[name]!;
    const bytes = await loadStored(fetcher, base, file, name, onProgress);
    await checkIntegrity(bytes, file.size, file.sha256, name);
    return bytes;
  };

  const moduleArguments = (wasm: Uint8Array<ArrayBuffer>, base: URL): ModuleArguments => ({
    wasmBinary: wasm.buffer,
    leanpyterEmit: (output) => {
      try {
        post({ type: "emit", output });
      } catch (error) {
        deps.log("warn", `leanpyter: dropped an output: ${messageOf(error)}`);
      }
    },
    onAbort: (what) => die(`it aborted (${describeFailure(what)})`),
    onExit: (code) => die(`it exited with status ${code}`),
    print: (text) => deps.log("info", text),
    printErr: (text) => {
      stderr.push(text);
      stderr.splice(0, Math.max(stderr.length - STDERR_TAIL_LINES, 0));
      deps.log("warn", text);
    },
    locateFile: (path) => new URL(path, base).href,
  });

  const boot = async (
    module: LeanpyterModule,
    init: InitSettings,
    manifest: Manifest,
  ): Promise<void> => {
    module.FS.mkdirTree(init.searchPath);
    if (module._leanpyter_web_boot() !== 0) {
      throw new Error(withStderr("Lean failed to initialize (leanpyter_web_boot)", stderr));
    }
    const info = parseInitReply(
      callWithStrings(module, module._leanpyter_web_call_init, [
        JSON.stringify(initSettings(init, bundle?.index)),
      ]),
    );
    if (info.githash !== manifest.lean.githash) {
      throw new Error(
        `the runtime is Lean ${info.lean} (${info.githash}), but the bundle manifest says ` +
          `Lean ${manifest.lean.version} (${manifest.lean.githash}); the bundle is inconsistent`,
      );
    }
    const memory = sharedMemory(module);
    if (memory === undefined) {
      throw new Error(
        "the runtime does not expose its shared memory (wasmMemory), so cells cannot be interrupted",
      );
    }
    runtime = { module, searchPath: init.searchPath };
    post({ type: "ready", memory, flagAddress: module._leanpyter_web_interrupt_flag(), ...info });
  };

  const start = async (message: Extract<ToWorker, { type: "start" }>): Promise<void> => {
    try {
      const problem = deps.isolationProblem();
      if (problem !== undefined) throw new Error(problem);
      const base = new URL(message.bundleUrl);
      const store = message.useCache ? await deps.openStore() : deps.noStore();
      const fetcher: Fetcher = { fetch: deps.fetch, store, pageOrigin: deps.pageOrigin };
      const manifestUrl = new URL(MANIFEST_NAME, base);
      const manifestBytes = await fetchBytes(fetcher, manifestUrl, "no-cache");
      const manifest = parseManifest(
        parseObject(new TextDecoder().decode(manifestBytes), manifestUrl.href),
      );
      const indexUrl = new URL(manifest.packIndex ?? ".", base);
      const index =
        manifest.packIndex === undefined
          ? emptyIndex(manifest)
          : parsePackIndex(
              parseObject(
                new TextDecoder().decode(
                  await loadFile(fetcher, base, manifest, manifest.packIndex),
                ),
                indexUrl.href,
              ),
              indexUrl.href,
            );
      if (index.lean.githash !== manifest.lean.githash) {
        throw new Error(
          `the packs are for Lean ${index.lean.githash}, but the runtime is ${manifest.lean.githash}; ` +
            ".olean files only load in the Lean build that wrote them",
        );
      }
      bundle = { fetcher, index, indexUrl };
      const info: BundleInfo = { lean: manifest.lean, packs: summarize(index) };
      post({ type: "bundle", info });
      const entryUrl = new URL(manifest.entry, base);
      const entry = await fetchBytes(fetcher, entryUrl, "no-cache");
      const entryFile = manifest.files[manifest.entry]!;
      await checkIntegrity(entry, entryFile.size, entryFile.sha256, manifest.entry);
      const wasm = await loadFile(
        fetcher,
        base,
        manifest,
        manifest.wasm,
        progressPoster({ kind: "runtime" }),
      );
      const factory = await deps.importFactory(entryUrl.href);
      const module = await factory(moduleArguments(wasm, base));
      await boot(module, message.init, manifest);
      booted.resolve(true);
      queueLoad(message.preload);
    } catch (error) {
      booted.resolve(false);
      post({
        type: "failed",
        message: dead ? withStderr(messageOf(error), stderr) : messageOf(error),
      });
    }
  };

  const loadPack = async (name: string): Promise<void> => {
    const pack = bundle?.index?.packs[name];
    if (runtime === undefined || bundle === undefined || dead) {
      post({ type: "loadFailed", name, message: "the Lean runtime is not running" });
    } else if (loaded.has(name)) {
      post({ type: "loaded", name });
    } else if (pack === undefined) {
      post({ type: "loadFailed", name, message: `the bundle has no pack for ${name}` });
    } else {
      try {
        const content = await loadStored(
          bundle.fetcher,
          bundle.indexUrl,
          pack,
          `pack ${name}`,
          progressPoster({ kind: "pack", name }),
        );
        await verifyPackFiles(name, pack, content);
        if (dead) return;
        writePack(runtime.module.FS, runtime.searchPath, pack, content);
        loaded.add(name);
        post({ type: "loaded", name });
      } catch (error) {
        post({ type: "loadFailed", name, message: messageOf(error) });
      }
    }
  };

  const queueLoad = (names: readonly string[]): void => {
    loading = loading.then(async () => {
      for (const name of names) await loadPack(name);
    });
  };

  const call = (id: number, kind: CallKind, content: string): void => {
    if (runtime === undefined || dead) {
      post({
        type: "reply",
        id,
        reply: JSON.stringify({ kernelError: "the Lean runtime is not running" }),
      });
      return;
    }
    try {
      const module = runtime.module;
      post({
        type: "reply",
        id,
        reply: callWithStrings(module, module._leanpyter_web_call, [kind, content]),
      });
    } catch (error) {
      die(describeFailure(error));
    }
  };

  return (message) => {
    switch (message.type) {
      case "start":
        void start(message);
        break;
      case "call":
        call(message.id, message.kind, message.content);
        break;
      case "load":
        queueLoad(message.names);
        break;
    }
  };
};
