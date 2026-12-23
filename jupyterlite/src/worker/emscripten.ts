/**
 * The Emscripten module of the bundle, as far as the worker uses it.  The
 * README's "What the wasm bundle must provide" lists the link settings that
 * produce these members.
 */
import type { PackFileSystem } from "../bundle/packs.ts";

/** The part of Emscripten's `FS` that the worker uses: `mkdirTree` and `writeFile`. */
export type ModuleFileSystem = PackFileSystem;

/** The runtime created by the bundle's module factory. */
export interface LeanpyterModule {
  readonly _leanpyter_web_boot: () => number;
  readonly _leanpyter_web_call_init: (config: number) => number;
  readonly _leanpyter_web_call: (kind: number, content: number) => number;
  readonly _leanpyter_web_interrupt_flag: () => number;
  readonly _free: (pointer: number) => void;
  readonly stringToNewUTF8: (text: string) => number;
  readonly UTF8ToString: (pointer: number) => string;
  readonly FS: ModuleFileSystem;
  /** The shared memory, from `EXPORTED_RUNTIME_METHODS=wasmMemory`. */
  readonly wasmMemory?: WebAssembly.Memory;
  /** A view of the memory, used when `wasmMemory` is not exported. */
  readonly HEAPU8?: Uint8Array;
}

/** What the worker passes to the module factory; Emscripten reads these as `Module.*`. */
export interface ModuleArguments {
  /** The checked binary, so Emscripten does not fetch it. */
  readonly wasmBinary: ArrayBuffer;
  /** Called by `web/glue.c` with the JSON text of each output. */
  readonly leanpyterEmit: (json: string) => void;
  readonly onAbort: (what: unknown) => void;
  readonly onExit: (code: number) => void;
  readonly print: (text: string) => void;
  readonly printErr: (text: string) => void;
  /** Resolves other files the runtime asks for against the bundle directory. */
  readonly locateFile: (path: string, prefix: string) => string;
}

/** The default export of the bundle's entry module (`-sMODULARIZE -sEXPORT_ES6`). */
export type ModuleFactory = (args: ModuleArguments) => Promise<LeanpyterModule>;

/**
 * Calls an exported function with C strings and returns its result string,
 * which the function allocated and the caller frees.  An exception means the
 * runtime died, and its memory is then left alone.
 */
export const callWithStrings = (
  module: LeanpyterModule,
  fn: (...pointers: number[]) => number,
  args: readonly string[],
): string => {
  const pointers = args.map((a) => module.stringToNewUTF8(a));
  const result = fn(...pointers);
  const text = module.UTF8ToString(result);
  module._free(result);
  pointers.forEach((p) => module._free(p));
  return text;
};

/** The runtime's shared memory, if the module exposes it. */
export const sharedMemory = (
  module: LeanpyterModule,
): WebAssembly.Memory | SharedArrayBuffer | undefined => {
  if (module.wasmMemory !== undefined) return module.wasmMemory;
  const buffer = module.HEAPU8?.buffer;
  return typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer
    ? buffer
    : undefined;
};

/** Describes what a failed call threw: an exit status, an abort, or another error. */
export const describeFailure = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    const e = error as {
      readonly name?: unknown;
      readonly status?: unknown;
      readonly message?: unknown;
    };
    if (e.name === "ExitStatus") return `the runtime exited with status ${String(e.status)}`;
    if (typeof e.message === "string") return e.message;
  }
  return String(error);
};
